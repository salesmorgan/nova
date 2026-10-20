/**
 * @nova/media — process backend.
 *
 * Runs media jobs as child processes (FFmpeg, etc.) using **argument arrays**
 * (never a shell string), with stderr→progress streaming, per-job cancellation
 * (kill), a timeout, and output read back into a {@link MediaOutput}.
 *
 * The backend is generic: a caller supplies a {@link ProcessPlanner} that maps a
 * job to `{ command, args, outputPath }`. `createFfmpegPlanner` is the built-in
 * planner for video poster/transcode. Keeping FFmpeg knowledge here (not in the
 * engine) means the engine stays backend-agnostic and codec deps stay optional.
 */

import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { CancellationError } from "@nova/core";
import type { JobProgressUpdate } from "@nova/core";
import type { JobBackend, MediaJob, MediaOutput } from "./index.js";

/** Filesystem context handed to a planner for one job. */
export interface ProcessPlanContext {
  workDir: string;
  /** The job's `input` bytes, already written here. */
  inputPath: string;
  /** A default output path inside `workDir` (planners may prefer their own). */
  outputPath: string;
}

/** How to run one job as a process. */
export interface ProcessJobPlan {
  command: string;
  args: string[];
  /** If set, this file is read into `MediaOutput.bytes` after success. */
  outputPath?: string;
  /** Output format tag (defaults to `"bin"`). */
  format?: string;
  width?: number;
  height?: number;
  meta?: Record<string, unknown>;
  /** Extra environment variables merged over `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** Map a stderr line to a 0..1 progress fraction, or `undefined` to ignore. */
  onStderr?: (line: string) => number | undefined;
}

export type ProcessPlanner = (job: MediaJob, ctx: ProcessPlanContext) => ProcessJobPlan;

export interface ProcessJobBackendOptions {
  planner: ProcessPlanner;
  /** Max concurrent processes. Defaults to 1. */
  maxProcesses?: number;
  /** Default timeout in ms; `0` disables. Defaults to `0`. */
  timeoutMs?: number;
  /** Receives every raw stderr line (debug/telemetry). */
  onStderrLine?: (line: string) => void;
}

export class ProcessJobBackend implements JobBackend {
  public readonly name = "process";
  public readonly maxConcurrency: number;
  private readonly planner: ProcessPlanner;
  private readonly timeoutMs: number;
  private readonly onStderrLine?: (line: string) => void;
  private readonly children = new Set<ChildProcess>();
  private nextId = 1;

  constructor(options: ProcessJobBackendOptions) {
    this.planner = options.planner;
    this.maxConcurrency = options.maxProcesses ?? 1;
    if (!Number.isInteger(this.maxConcurrency) || this.maxConcurrency <= 0) {
      throw new RangeError("ProcessJobBackend maxProcesses must be a positive integer.");
    }
    this.timeoutMs = options.timeoutMs ?? 0;
    if (!Number.isFinite(this.timeoutMs) || this.timeoutMs < 0) {
      throw new RangeError("ProcessJobBackend timeoutMs must be a non-negative number.");
    }
    this.onStderrLine = options.onStderrLine;
  }

  async run(job: MediaJob): Promise<MediaOutput> {
    if (job.token?.isCancelled) throw new CancellationError();
    const workDir = await mkdtemp(path.join(os.tmpdir(), "nova-media-"));
    const inputPath = path.join(workDir, "input.bin");
    const outputPath = path.join(workDir, "output.bin");
    try {
      await writeFile(inputPath, job.input);
      const plan = this.planner(job, { workDir, inputPath, outputPath });
      await this.spawnProcess(plan, job);
      let bytes = new Uint8Array(0);
      if (plan.outputPath) {
        bytes = new Uint8Array(await readFile(plan.outputPath));
      }
      return {
        bytes,
        format: plan.format ?? "bin",
        width: plan.width,
        height: plan.height,
        meta: plan.meta,
      };
    } finally {
      await rm(workDir, { recursive: true, force: true }).catch(() => {
        // Best-effort temp cleanup.
      });
    }
  }

  async close(): Promise<void> {
    for (const child of this.children) {
      try {
        child.kill("SIGKILL");
      } catch {
        // Process already exited.
      }
    }
    this.children.clear();
  }

  private spawnProcess(plan: ProcessJobPlan, job: MediaJob): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const id = this.nextId++;
      let settled = false;
      let unregister: (() => void) | undefined;
      let stderrTail = "";
      let pendingLine = "";

      const child = spawn(plan.command, plan.args, {
        shell: false,
        windowsHide: true,
        env: plan.env ? { ...process.env, ...plan.env } : undefined,
      });
      this.children.add(child);

      const finalize = (error?: Error): void => {
        if (settled) return;
        settled = true;
        this.children.delete(child);
        if (timer) clearTimeout(timer);
        if (unregister) unregister();
        if (error) reject(error);
        else resolve();
      };

      const timer =
        this.timeoutMs > 0
          ? setTimeout(() => {
              child.kill("SIGKILL");
              finalize(new Error(`Media process timed out after ${this.timeoutMs} ms.`));
            }, this.timeoutMs)
          : null;

      if (job.token) {
        unregister = job.token.onCancelled(() => {
          child.kill("SIGKILL");
          finalize(new CancellationError());
        });
      }

      child.stderr?.on("data", (chunk: Buffer) => {
        const text = chunk.toString();
        stderrTail = (stderrTail + text).slice(-1000);
        if (!this.onStderrLine && !plan.onStderr) return;
        pendingLine += text;
        const lines = pendingLine.split(/\r?\n/);
        pendingLine = lines.pop() ?? "";
        for (const line of lines) {
          if (this.onStderrLine) this.onStderrLine(line);
          const fraction = plan.onStderr?.(line);
          if (typeof fraction === "number" && job.onProgress) {
            const update: JobProgressUpdate = { jobId: id, progress: fraction, message: line };
            job.onProgress(update);
          }
        }
      });

      child.on("error", (error: Error) => finalize(error));
      child.on("close", (code: number | null) => {
        if (code === 0) {
          finalize();
        } else {
          finalize(
            new Error(`Media process exited with code ${code}.${stderrTail ? ` ${stderrTail.trim()}` : ""}`)
          );
        }
      });
    });
  }
}

// ---------------------------------------------------------------------------
// Built-in FFmpeg planner (video poster / transcode)
// ---------------------------------------------------------------------------

export interface FfmpegPlannerOptions {
  /** FFmpeg executable. Defaults to `"ffmpeg"` (resolved from `PATH`). */
  ffmpegPath?: string;
}

type FfmpegParams = Record<string, unknown>;

function numberParam(params: FfmpegParams, key: string, fallback: number): number {
  const value = params[key];
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

/**
 * Reduce a user-supplied format to a safe file extension: letters and digits
 * only. A format becomes part of an output path, so it must never be able to
 * carry path separators or `..` out of the job's work directory.
 */
export function sanitizeExtension(value: string, fallback = "jpg"): string {
  const cleaned = value.toLowerCase().replace(/[^a-z0-9]/g, "");
  return cleaned.length > 0 ? cleaned : fallback;
}

/** Parse an FFmpeg `time=HH:MM:SS.ms` progress line into a 0..1 fraction. */
export function ffmpegTimeProgress(line: string, durationSec: number): number | undefined {
  if (!(durationSec > 0)) return undefined;
  const match = /time=(\d+):(\d{2}):(\d{2}(?:\.\d+)?)/.exec(line);
  if (!match) return undefined;
  const seconds = Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
  return Math.max(0, Math.min(1, seconds / durationSec));
}

/**
 * Planner for a small set of video jobs. Kinds:
 *  - `video.poster`    params `{ at?, format? }` → one frame as jpg/png.
 *  - `video.transcode` params `{ preset?: "mp4"|"webm", crf?, speed?,
 *                        start?, duration?, crop?, width?, height?, copy? }`.
 *    `copy: true` stream-copies (`-c copy`) for a lossless repackage/trim and is
 *    mutually exclusive with the crop/scale filters.
 */
export function createFfmpegPlanner(options: FfmpegPlannerOptions = {}): ProcessPlanner {
  const ffmpeg = options.ffmpegPath ?? "ffmpeg";
  return (job, ctx) => {
    const params: FfmpegParams = job.params ?? {};
    switch (job.kind) {
      case "video.poster": {
        // The format becomes a file extension: it must never be able to carry
        // path separators or traversal into the job's work directory.
        const format = sanitizeExtension(typeof params.format === "string" ? params.format : "jpg");
        const out = path.join(ctx.workDir, `poster.${format}`);
        const args = ["-y", "-hide_banner", "-loglevel", "error"];
        const at = numberParam(params, "at", 0);
        if (at > 0) args.push("-ss", String(at));
        args.push("-i", ctx.inputPath, "-frames:v", "1", out);
        return { command: ffmpeg, args, outputPath: out, format };
      }
      case "video.transcode": {
        const preset = typeof params.preset === "string" ? params.preset : "mp4";
        const crf = numberParam(params, "crf", preset === "webm" ? 40 : 28);
        const durationSec = numberParam(params, "duration", 0);
        const startSec = numberParam(params, "start", 0);

        // Optional trim (start/duration), crop, and scale → one -vf chain.
        const filters: string[] = [];
        const crop = params.crop as { x?: number; y?: number; w?: number; h?: number } | undefined;
        if (crop) {
          const w = numberParam(crop as FfmpegParams, "w", 0);
          const h = numberParam(crop as FfmpegParams, "h", 0);
          const x = numberParam(crop as FfmpegParams, "x", 0);
          const y = numberParam(crop as FfmpegParams, "y", 0);
          if (w > 0 && h > 0) filters.push(`crop=${w}:${h}:${x}:${y}`);
        }
        const width = numberParam(params, "width", 0);
        const height = numberParam(params, "height", 0);
        if (width > 0 || height > 0) {
          filters.push(`scale=${width > 0 ? width : -2}:${height > 0 ? height : -2}`);
        }
        const vf = filters.length > 0 ? ["-vf", filters.join(",")] : [];
        const seek = startSec > 0 ? ["-ss", String(startSec)] : [];
        const limit = durationSec > 0 ? ["-t", String(durationSec)] : [];

        // Lossless repackage/trim: stream-copy without re-encoding. Cannot be
        // combined with crop/scale (those require a filter graph → re-encode).
        if (params.copy === true) {
          if (filters.length > 0) {
            throw new Error("video.transcode: 'copy' cannot be combined with crop/scale filters.");
          }
          const out = path.join(ctx.workDir, preset === "webm" ? "out.webm" : "out.mp4");
          return {
            command: ffmpeg,
            args: [
              "-y", "-hide_banner", "-loglevel", "error",
              ...seek, "-i", ctx.inputPath, ...limit,
              "-c", "copy", "-avoid_negative_ts", "make_zero",
              out,
            ],
            outputPath: out,
            format: preset,
            onStderr: (line) => ffmpegTimeProgress(line, durationSec),
          };
        }

        if (preset === "webm") {
          const out = path.join(ctx.workDir, "out.webm");
          return {
            command: ffmpeg,
            args: [
              "-y", "-hide_banner", "-loglevel", "error",
              ...seek, "-i", ctx.inputPath, ...limit, ...vf,
              "-c:v", "libvpx-vp9", "-b:v", "0", "-crf", String(crf),
              "-c:a", "libopus",
              out,
            ],
            outputPath: out,
            format: "webm",
            onStderr: (line) => ffmpegTimeProgress(line, durationSec),
          };
        }
        const out = path.join(ctx.workDir, "out.mp4");
        const speed = typeof params.speed === "string" ? params.speed : "veryfast";
        // h264 with yuv420p requires even dimensions. When the caller did not
        // ask for a size, round the source down to even numbers so odd-sized
        // sources do not fail with "width not divisible by 2".
        const mp4Filters = filters.slice();
        if (mp4Filters.length === 0) {
          mp4Filters.push("scale=trunc(iw/2)*2:trunc(ih/2)*2");
        } else if (!mp4Filters.some((f) => f.startsWith("scale="))) {
          mp4Filters.push("scale=trunc(iw/2)*2:trunc(ih/2)*2");
        }
        const mp4Vf = ["-vf", mp4Filters.join(",")];
        return {
          command: ffmpeg,
          args: [
            "-y", "-hide_banner", "-loglevel", "error", "-stats",
            ...seek, "-i", ctx.inputPath, ...limit, ...mp4Vf,
            "-c:v", "libx264", "-preset", speed, "-crf", String(crf),
            "-pix_fmt", "yuv420p", "-c:a", "aac", "-movflags", "+faststart",
            out,
          ],
          outputPath: out,
          format: "mp4",
          onStderr: (line) => ffmpegTimeProgress(line, durationSec),
        };
      }
      default:
        throw new Error(`Unsupported media kind: ${job.kind}`);
    }
  };
}
