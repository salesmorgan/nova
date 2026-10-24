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
import { mkdirSync } from "node:fs";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { CancellationError } from "@nova/core";
import type { JobProgressUpdate } from "@nova/core";
import { renditionBitrateKbps } from "./index.js";
import type { JobBackend, MediaJob, MediaOutput, VideoRendition } from "./index.js";

/**
 * Collect every file below a directory, keyed by its path relative to that
 * directory (POSIX separators). Used by the adaptive-streaming jobs, which
 * produce a tree of playlists and segments instead of one file.
 */
async function collectDirectoryFiles(dir: string): Promise<Record<string, Uint8Array>> {
  const files: Record<string, Uint8Array> = {};

  const walk = async (current: string, prefix: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        await walk(full, relative);
        continue;
      }
      if (!entry.isFile()) continue;
      files[relative] = new Uint8Array(await readFile(full));
    }
  };

  await walk(dir, "");
  return files;
}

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
  /**
   * If set, every file below this directory is collected after success and
   * returned in `MediaOutput.files`, keyed by its path relative to the
   * directory. Adaptive streaming (HLS/DASH) produces a whole tree of
   * playlists and segments, not a single file.
   */
  outputDir?: string;
  /**
   * The working directory of the process. FFmpeg writes some files (e.g. the
   * fMP4 init segment of an HLS stream) relative to its working directory
   * rather than to the playlist, so the process has to run *inside* the output
   * directory - otherwise the init file ends up in the directory the CLI was
   * started from, and the playlist points at a file that is not there.
   */
  cwd?: string;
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
      let files: Record<string, Uint8Array> | undefined;
      if (plan.outputDir) {
        files = await collectDirectoryFiles(plan.outputDir);
      }
      return {
        bytes,
        files,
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
        cwd: plan.cwd,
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
// Probing (ffprobe)
// ---------------------------------------------------------------------------

/** What a probe of a media file found. */
export interface MediaProbe {
  /** The source has an audio stream. */
  hasAudio: boolean;
  /** The width of the video stream in pixels (0 when there is none). */
  width: number;
  /** The height of the video stream in pixels (0 when there is none). */
  height: number;
  /** The duration in seconds (0 when unknown). */
  durationSec: number;
}

/**
 * Probe a media file with `ffprobe`.
 *
 * The adaptive-stream planner needs to know whether the source has an audio
 * track: the variant map refers to the audio streams by index, and a map that
 * points at a stream that does not exist makes FFmpeg fail.
 */
export async function probeMedia(
  input: Uint8Array,
  options: { ffprobePath?: string } = {}
): Promise<MediaProbe> {
  const ffprobe = options.ffprobePath ?? "ffprobe";
  const workDir = await mkdtemp(path.join(os.tmpdir(), "nova-probe-"));
  const inputPath = path.join(workDir, "input.bin");
  try {
    await writeFile(inputPath, input);
    const raw = await new Promise<string>((resolve, reject) => {
      const child = spawn(
        ffprobe,
        ["-v", "error", "-show_streams", "-show_format", "-of", "json", inputPath],
        { shell: false, windowsHide: true }
      );
      let stdout = "";
      let stderr = "";
      child.stdout?.on("data", (chunk: Buffer) => {
        stdout += chunk.toString();
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        stderr += chunk.toString();
      });
      child.on("error", (error: Error) => reject(error));
      child.on("close", (code: number | null) => {
        if (code === 0) resolve(stdout);
        else reject(new Error(`ffprobe exited with code ${code}. ${stderr.trim()}`));
      });
    });

    const parsed = JSON.parse(raw) as {
      streams?: Array<{ codec_type?: string; width?: number; height?: number }>;
      format?: { duration?: string };
    };
    const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
    const video = streams.find((stream) => stream.codec_type === "video");
    const hasAudio = streams.some((stream) => stream.codec_type === "audio");
    const duration = Number(parsed.format?.duration);

    return {
      hasAudio,
      width: video?.width ?? 0,
      height: video?.height ?? 0,
      durationSec: Number.isFinite(duration) && duration > 0 ? duration : 0,
    };
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => {
      // Best-effort temp cleanup.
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

/** Parse an FFmpeg `time=HH:MM:SS.ms` progress line into a 0..1 fraction. */export function ffmpegTimeProgress(line: string, durationSec: number): number | undefined {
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
      case "video.adaptive": {
        // Adaptive streaming (HLS / DASH): one FFmpeg run produces a whole
        // tree - a master playlist, one media playlist per rendition and the
        // media segments - so the plan collects a directory, not a file.
        const format = params.format === "dash" ? "dash" : "hls";
        const rawRenditions = Array.isArray(params.renditions)
          ? (params.renditions as unknown[])
          : [];
        const renditions: VideoRendition[] = [];
        for (const entry of rawRenditions) {
          const value = entry as { width?: unknown; bitrateKbps?: unknown } | undefined;
          const width = Number(value?.width);
          if (!Number.isFinite(width) || width <= 0) continue;
          const bitrate = Number(value?.bitrateKbps);
          const rendition: VideoRendition = { width: Math.round(width) };
          if (Number.isFinite(bitrate) && bitrate > 0) rendition.bitrateKbps = Math.round(bitrate);
          renditions.push(rendition);
        }
        if (renditions.length === 0) {
          throw new Error("video.adaptive: at least one rendition with a width is required.");
        }

        const hasAudio = params.hasAudio !== false;
        const segmentSeconds = numberParam(params, "segmentSeconds", 6);
        const speed = typeof params.speed === "string" ? params.speed : "veryfast";
        const audioBitrate = typeof params.audioBitrate === "string" ? params.audioBitrate : "128k";

        // Split the source into one scaled stream per rendition.
        const splitLabels = renditions.map((_, index) => `[v${index}]`).join("");
        const filterParts = [`[0:v]split=${renditions.length}${splitLabels}`];
        const scaleLabels: string[] = [];
        renditions.forEach((rendition, index) => {
          // force_divisible_by=2: h264 with yuv420p needs even dimensions.
          scaleLabels.push(
            `[v${index}]scale=w=${rendition.width}:h=-2:force_original_aspect_ratio=decrease:force_divisible_by=2[v${index}o]`
          );
        });
        const filterComplex = [...filterParts, ...scaleLabels].join(";");

        const args: string[] = [
          "-y",
          "-hide_banner",
          "-loglevel",
          "error",
          "-stats",
          "-i",
          ctx.inputPath,
          "-filter_complex",
          filterComplex,
        ];

        // Map every rendition, and the audio once per rendition (each variant
        // needs its own audio stream in the playlist).
        renditions.forEach((_, index) => {
          args.push("-map", `[v${index}o]`);
          if (hasAudio) args.push("-map", "0:a:0");
        });

        renditions.forEach((rendition, index) => {
          args.push(
            `-b:v:${index}`,
            `${renditionBitrateKbps(rendition)}k`,
            `-maxrate:v:${index}`,
            `${Math.round(renditionBitrateKbps(rendition) * 1.07)}k`,
            `-bufsize:v:${index}`,
            `${renditionBitrateKbps(rendition) * 2}k`
          );
        });
        args.push("-c:v", "libx264", "-preset", speed, "-pix_fmt", "yuv420p");
        if (hasAudio) args.push("-c:a", "aac", "-b:a", audioBitrate);

        // The variant map ties the encoded streams to the playlists. The name
        // becomes part of the file names, so it has to be unique.
        const variantMap = renditions
          .map((rendition, index) => {
            const name = `${rendition.width}p`;
            return hasAudio ? `v:${index},a:${index},name:${name}` : `v:${index},name:${name}`;
          })
          .join(" ");

        // Everything lands flat in one directory: a playlist refers to its
        // init segment and its segments by name, relative to itself.
        const outputDir = path.join(ctx.workDir, format);
        // The process runs inside it, so it has to exist before it starts.
        mkdirSync(outputDir, { recursive: true });
        const durationSec = numberParam(params, "duration", 0);

        if (format === "dash") {
          args.push(
            "-f",
            "dash",
            "-use_template",
            "1",
            "-use_timeline",
            "1",
            "-seg_duration",
            String(segmentSeconds),
            "-var_stream_map",
            variantMap,
            "manifest.mpd"
          );
        } else {
          args.push(
            "-f",
            "hls",
            "-hls_time",
            String(segmentSeconds),
            "-hls_playlist_type",
            "vod",
            "-hls_segment_type",
            "fmp4",
            "-hls_fmp4_init_filename",
            "init.mp4",
            "-hls_segment_filename",
            "seg%v_%d.m4s",
            "-master_pl_name",
            "master.m3u8",
            "-var_stream_map",
            variantMap,
            "index%v.m3u8"
          );
        }

        return {
          command: ffmpeg,
          args,
          outputDir,
          // FFmpeg writes the fMP4 init segment relative to its working
          // directory, so the process runs inside the output directory.
          cwd: outputDir,
          format,
          meta: {
            renditions: renditions.map((rendition) => ({
              width: rendition.width,
              bitrateKbps: renditionBitrateKbps(rendition),
            })),
            hasAudio,
            segmentSeconds,
            manifest: format === "dash" ? "manifest.mpd" : "master.m3u8",
          },
          onStderr: (line) => ffmpegTimeProgress(line, durationSec),
        };
      }
      case "audio.transcode": {
        // The audio counterpart of video.transcode (F-50): one source becomes
        // an mp3 / ogg / m4a file, with the same optional trim. A video input
        // is allowed - `-vn` drops the picture and keeps the sound.
        const preset = typeof params.preset === "string" ? params.preset : "mp3";
        const bitrate = typeof params.bitrate === "string" ? params.bitrate : "128k";
        const durationSec = numberParam(params, "duration", 0);
        const startSec = numberParam(params, "start", 0);
        const seek = startSec > 0 ? ["-ss", String(startSec)] : [];
        const limit = durationSec > 0 ? ["-t", String(durationSec)] : [];

        if (preset === "ogg") {
          const out = path.join(ctx.workDir, "out.ogg");
          return {
            command: ffmpeg,
            args: [
              "-y", "-hide_banner", "-loglevel", "error",
              ...seek, "-i", ctx.inputPath, ...limit,
              "-vn", "-c:a", "libvorbis", "-b:a", bitrate,
              out,
            ],
            outputPath: out,
            format: "ogg",
            onStderr: (line) => ffmpegTimeProgress(line, durationSec),
          };
        }
        if (preset === "m4a") {
          const out = path.join(ctx.workDir, "out.m4a");
          return {
            command: ffmpeg,
            args: [
              "-y", "-hide_banner", "-loglevel", "error",
              ...seek, "-i", ctx.inputPath, ...limit,
              "-vn", "-c:a", "aac", "-b:a", bitrate,
              out,
            ],
            outputPath: out,
            format: "m4a",
            onStderr: (line) => ffmpegTimeProgress(line, durationSec),
          };
        }
        if (preset === "copy") {
          // Lossless repackage/trim: stream-copy without re-encoding.
          const ext = sanitizeExtension(typeof params.copyExt === "string" ? params.copyExt : "m4a", "m4a");
          const out = path.join(ctx.workDir, `out.${ext}`);
          return {
            command: ffmpeg,
            args: [
              "-y", "-hide_banner", "-loglevel", "error",
              ...seek, "-i", ctx.inputPath, ...limit,
              "-vn", "-c", "copy", "-avoid_negative_ts", "make_zero",
              out,
            ],
            outputPath: out,
            format: ext,
            onStderr: (line) => ffmpegTimeProgress(line, durationSec),
          };
        }
        const out = path.join(ctx.workDir, "out.mp3");
        return {
          command: ffmpeg,
          args: [
            "-y", "-hide_banner", "-loglevel", "error", "-stats",
            ...seek, "-i", ctx.inputPath, ...limit,
            "-vn", "-c:a", "libmp3lame", "-b:a", bitrate,
            out,
          ],
          outputPath: out,
          format: "mp3",
          onStderr: (line) => ffmpegTimeProgress(line, durationSec),
        };
      }
      case "model.optimize": {
        // F-56: the Draco/KTX2 transcodes stay external tooling (gltf-transform
        // is the reference tool); Nova only builds the argv and stores the
        // output hash-addressed. `toolCommand` lets the CLI point at the
        // detected tool (or at node for a local install).
        const toolCommand =
          typeof params.toolCommand === "string" ? params.toolCommand : "gltf-transform";
        const toolArgs = Array.isArray(params.toolArgs)
          ? (params.toolArgs as unknown[]).filter((a): a is string => typeof a === "string")
          : [];
        const compress =
          params.compress === false ? [] : ["--compress", "draco"];
        const textureCompress =
          typeof params.textureCompress === "string" && params.textureCompress
            ? ["--texture-compress", params.textureCompress]
            : [];
        const out = path.join(ctx.workDir, "out.glb");
        return {
          command: toolCommand,
          args: [
            ...toolArgs,
            "optimize",
            ctx.inputPath,
            out,
            ...compress,
            ...textureCompress,
          ],
          outputPath: out,
          format: "glb",
          meta: {
            tool: path.basename(toolCommand),
            draco: compress.length > 0,
            textureCompress: params.textureCompress ?? null,
          },
        };
      }
      case "video.sprite": {        // A hover-preview sprite sheet: a grid of frames of the video in one
        // image, so a hover can step through the video by moving the
        // background position.
        const frameWidth = Math.max(1, Math.round(numberParam(params, "frameWidth", 160)));
        const frameHeight = Math.max(1, Math.round(numberParam(params, "frameHeight", 90)));
        const columns = Math.max(1, Math.round(numberParam(params, "columns", 6)));
        const rows = Math.max(1, Math.round(numberParam(params, "rows", 5)));
        const framesPerSecond = numberParam(params, "fps", 1);
        const format = params.format === "jpg" ? "jpg" : "png";

        const out = path.join(ctx.workDir, `sprite.${format}`);
        const args = [
          "-y",
          "-hide_banner",
          "-loglevel",
          "error",
          "-i",
          ctx.inputPath,
          "-vf",
          `fps=${framesPerSecond},scale=${frameWidth}:${frameHeight},tile=${columns}x${rows}`,
          "-frames:v",
          "1",
          out,
        ];
        return { command: ffmpeg, args, outputPath: out, format, width: frameWidth * columns, height: frameHeight * rows };
      }
      default:
        throw new Error(`Unsupported media kind: ${job.kind}`);
    }
  };
}
