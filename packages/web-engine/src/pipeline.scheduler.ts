/**
 * Pipeline scheduler (GAP-RT-01 Phase C).
 *
 * Runs the Nova project pipeline in a **child process** so a large project
 * never blocks the DevServer's event loop, and so the worker's parse/fragment
 * caches live outside the DevServer's RSS budget.
 *
 * Design notes:
 * - **One source of truth.** The child requires the same compiled
 *   `@nova/web-engine` module the server uses — the pipeline is never copied.
 * - **Bounded.** One pipeline job runs at a time; jobs for other projects
 *   queue behind it. A newer revision for the same project supersedes the
 *   running job, and every pending caller is answered with the newest result —
 *   the same coalescing contract as `ProjectPipeline.executeAsync`.
 * - **Never a hard dependency.** If the child cannot start, dies, or is
 *   released (e.g. by the memory governor), the job is re-run **in-process**
 *   so the caller is always answered — the scheduler can never wedge.
 * - **Cancellation.** An explicit cancel rejects the pending callers.
 */

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { CancellationError } from "@nova/core";
import type { Diagnostic } from "@nova/diagnostics";
import type { ElementNode } from "@nova/project-model";
import type { PipelineOptions, PipelineResult } from "./index.js";

export interface PipelineProjection {
  success: boolean;
  html?: string;
  manifest?: unknown;
  diagnostics: Diagnostic[];
  scannedFiles: string[];
  totalTokens: number;
  entryRoot?: ElementNode;
  componentNames: string[];
  components: Record<string, ElementNode>;
  entryState?: Record<string, string | number | boolean>;
}

export interface PipelineSchedulerOptions {
  /** Compiled worker entry. Defaults to `pipeline.worker.js` next to this module. */
  workerScript?: string;
  /** Node executable. Defaults to `process.execPath`. */
  nodePath?: string;
  /** Force the in-process path (no child process). */
  inline?: boolean;
  /** Working directory for the child process. */
  cwd?: string;
  /** In-process pipeline runner used for the inline fallback. */
  inlineRunner?: (projectDir: string, options: PipelineOptions) => Promise<PipelineResult>;
}

export interface PipelineJobStats {
  mode: "child" | "inline";
  running: number;
  queued: number;
  completed: number;
  failed: number;
  cancelled: number;
  /** Duration of the last finished job in milliseconds. */
  lastMs: number;
  lastOk: boolean | null;
  /** How many times the worker had to be (re)started. */
  childStarts: number;
  /** How many times the worker died unexpectedly (SYS-9901). */
  workerCrashes: number;
  /**
   * RSS of the worker process in bytes (its caches live there, not in the server).
   */
  childRssBytes: number;
}

interface PendingCaller {
  revision: number;
  resolve: (result: PipelineResult) => void;
  reject: (error: unknown) => void;
}

interface ScheduledJob {
  key: string;
  revision: number;
  projectDir: string;
  options: PipelineOptions;
}

interface ActiveJob {
  job: ScheduledJob;
  id: number;
  child: ChildProcessWithoutNullStreams | null;
  finish: (
    result: PipelineResult | null,
    error: unknown,
    mode: "resolve" | "reject" | "abandon"
  ) => void;
  cancel: (mode: "reject" | "abandon") => void;
}

function defaultWorkerScript(): string | undefined {
  const candidates = [
    path.join(__dirname, "pipeline.worker.js"),
    path.join(__dirname, "..", "dist", "pipeline.worker.js"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return undefined;
}

export class PipelineScheduler {
  private readonly options: PipelineSchedulerOptions;
  private child: ChildProcessWithoutNullStreams | null = null;
  private childBroken = false;
  private releasing = false;
  private nextId = 1;
  private nextRevision = 1;
  private active: ActiveJob | null = null;
  private readonly queued: ScheduledJob[] = [];
  private readonly pending = new Map<string, PendingCaller[]>();
  private completedCount = 0;
  private failedCount = 0;
  private cancelledCount = 0;
  private lastMs = 0;
  private lastOk: boolean | null = null;
  private childStarts = 0;
  private workerCrashes = 0;
  private childRssBytes = 0;
  private disposed = false;

  public constructor(options: PipelineSchedulerOptions = {}) {
    this.options = options;
  }

  public get mode(): "child" | "inline" {
    if (this.options.inline) return "inline";
    return this.childBroken ? "inline" : "child";
  }

  public stats(): PipelineJobStats {
    return {
      mode: this.mode,
      running: this.active ? 1 : 0,
      queued: this.queued.length,
      completed: this.completedCount,
      failed: this.failedCount,
      cancelled: this.cancelledCount,
      lastMs: Math.round(this.lastMs * 100) / 100,
      lastOk: this.lastOk,
      childStarts: this.childStarts,
      workerCrashes: this.workerCrashes,
      childRssBytes: this.childRssBytes,
    };
  }

  /**
   * Run the pipeline for a project. Callers for the same project coalesce: a
   * newer revision supersedes the running job and all of them are resolved
   * with the newest result.
   */
  public run(projectDir: string, options: PipelineOptions = {}): Promise<PipelineResult> {
    if (this.disposed) {
      return Promise.reject(new Error("PipelineScheduler is disposed."));
    }
    const resolvedDir = path.resolve(projectDir);
    const key = options.entryFile
      ? `${resolvedDir}::${path.resolve(options.entryFile)}`
      : resolvedDir;
    const revision = options.projectRevision ?? this.nextRevision++;

    return new Promise<PipelineResult>((resolve, reject) => {
      const list = this.pending.get(key) ?? [];
      list.push({ revision, resolve, reject });
      this.pending.set(key, list);

      // A newer revision for the same key supersedes any queued job.
      const queuedIndex = this.queued.findIndex((job) => job.key === key);
      if (queuedIndex >= 0) {
        const queuedJob = this.queued[queuedIndex];
        this.queued.splice(queuedIndex, 1);
        if (revision <= queuedJob.revision) return; // an older revision never wins
      }

      // A newer revision for the same key also supersedes the *running* job:
      // stop it (its callers stay pending and are answered by the new job).
      if (this.active && this.active.job.key === key && revision > this.active.job.revision) {
        const superseded = this.active;
        this.active = null;
        this.cancelledCount++;
        superseded.cancel("abandon");
      }

      this.queued.push({ key, revision, projectDir: resolvedDir, options });
      this.pump();
    });
  }

  /** Cancel the running job (if any). Pending callers are rejected. */
  public cancelCurrent(reason = "Pipeline job cancelled."): void {
    const active = this.active;
    if (active) {
      this.active = null;
      active.cancel("reject");
    }
    // Reject every caller that is still waiting, even when no job was running
    // (a caller may be queued behind another key).
    for (const [key, list] of [...this.pending]) {
      if (list.length === 0) continue;
      this.pending.delete(key);
      for (const caller of list) {
        caller.reject(new CancellationError(reason));
      }
    }
    this.queued.length = 0;
  }

  /** Stop the child process and release resources. */
  public async dispose(): Promise<void> {
    this.disposed = true;
    this.cancelCurrent("Pipeline scheduler disposed.");
    const child = this.child;
    this.child = null;
    if (child) {
      try {
        child.kill();
      } catch {
        // already gone
      }
    }
  }

  /**
   * Release the worker process (memory governor, RT-02). The next job
   * transparently starts a fresh worker; a job that was in flight is re-run
   * in-process so no request is ever left hanging.
   */
  public releaseWorker(): void {
    if (!this.child) return;
    // Mark the kill as intentional so the exit handler restarts the job with a
    // fresh worker instead of falling back to an in-process run.
    this.releasing = true;
    this.killChild();
  }

  private pump(): void {
    if (this.active || this.queued.length === 0) return;
    const job = this.queued.shift();
    if (!job) return;
    this.startJob(job);
  }

  private startJob(job: ScheduledJob): void {
    const jobId = this.nextId++;
    const started = Date.now();
    let settled = false;

    const finish = (
      result: PipelineResult | null,
      error: unknown,
      mode: "resolve" | "reject" | "abandon" = "resolve"
    ): void => {
      if (settled) return;
      settled = true;
      if (this.active && this.active.id === jobId) this.active = null;
      this.lastMs = Date.now() - started;
      if (mode === "abandon") {
        // Superseded: the pending callers are answered by the newer job.
        return;
      }
      const list = this.pending.get(job.key) ?? [];
      const remaining: PendingCaller[] = [];
      for (const caller of list) {
        if (caller.revision <= job.revision) {
          if (error) {
            this.failedCount++;
            caller.reject(error);
          } else {
            this.completedCount++;
            this.lastOk = result?.success ?? null;
            caller.resolve(result as PipelineResult);
          }
        } else {
          remaining.push(caller);
        }
      }
      if (remaining.length > 0) this.pending.set(job.key, remaining);
      else this.pending.delete(job.key);
      this.pump();
    };

    const runInline = (): void => {
      const runner = this.options.inlineRunner;
      if (!runner) {
        finish(null, new Error("No inline pipeline runner configured."), "reject");
        return;
      }
      runner(job.projectDir, job.options).then(
        (result) => finish(result, null),
        (error) => finish(null, error)
      );
    };

    const useChild = !this.options.inline && !this.childBroken;
    if (!useChild) {
      this.active = {
        job,
        id: jobId,
        child: null,
        finish,
        cancel: (mode) => {
          this.cancelledCount++;
          finish(null, new CancellationError("Pipeline job cancelled."), mode);
        },
      };
      runInline();
      return;
    }

    const child = this.ensureChild();
    if (!child) {
      this.childBroken = true;
      this.active = {
        job,
        id: jobId,
        child: null,
        finish,
        cancel: (mode) => {
          this.cancelledCount++;
          finish(null, new CancellationError("Pipeline job cancelled."), mode);
        },
      };
      runInline();
      return;
    }

    this.active = {
      job,
      id: jobId,
      child,
      finish,
      cancel: (mode) => {
        this.killChild();
        finish(null, new CancellationError("Pipeline job superseded."), mode);
      },
    };

    let buffer = "";
    const onData = (chunk: Buffer): void => {
      buffer += chunk.toString("utf-8");
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf("\n");
        if (!line) continue;
        let response: {
          id: number;
          ok: boolean;
          result?: PipelineProjection;
          error?: string;
          rss?: number;
        };
        try {
          response = JSON.parse(line);
        } catch {
          continue;
        }
        if (response.id !== jobId) continue;
        child.stdout.off("data", onData);
        if (typeof response.rss === "number" && response.rss > 0) {
          this.childRssBytes = response.rss;
        }
        if (!response.ok) {
          finish(null, new Error(response.error ?? "Pipeline worker failed."), "reject");
          return;
        }
        finish(this.toResult(response.result as PipelineProjection), null);
      }
    };
    child.stdout.on("data", onData);

    try {
      child.stdin.write(
        JSON.stringify({
          id: jobId,
          projectDir: job.projectDir,
          options: { ...job.options, cancellationToken: undefined, projectRevision: job.revision },
        }) + "\n"
      );
    } catch {
      child.stdout.off("data", onData);
      this.childBroken = true;
      runInline();
    }
  }

  private toResult(projection: PipelineProjection): PipelineResult {
    return {
      success: projection.success,
      html: projection.html,
      manifest: projection.manifest as PipelineResult["manifest"],
      diagnostics: projection.diagnostics,
      scannedFiles: projection.scannedFiles,
      totalTokens: projection.totalTokens,
      entryRoot: projection.entryRoot,
      entryState: projection.entryState,
    };
  }

  private ensureChild(): ChildProcessWithoutNullStreams | null {
    if (this.child && !this.child.killed) return this.child;
    const script = this.options.workerScript ?? defaultWorkerScript();
    if (!script || !fs.existsSync(script)) {
      this.childBroken = true;
      return null;
    }
    try {
      const child = spawn(this.options.nodePath ?? process.execPath, [script], {
        cwd: this.options.cwd,
        shell: false,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      }) as ChildProcessWithoutNullStreams;
      child.stdout.setEncoding("utf-8");
      child.stderr.resume(); // drain: never block the child on a full pipe
      child.on("error", () => {
        this.childBroken = true;
      });
      child.on("exit", () => {
        if (this.child === child) this.child = null;
        const active = this.active;
        // An exit that is not our in-flight job (a deliberate release or a
        // supersede) needs no recovery.
        if (!active || active.child !== child) return;
        this.active = null;
        if (this.releasing) {
          // Released on purpose (memory governor): restart the job with a
          // fresh worker — the pipeline keeps running off-thread.
          this.releasing = false;
          this.startJob(active.job);
          return;
        }
        // The worker died unexpectedly: answer the caller with an in-process
        // run instead of leaving it hanging forever.
        this.workerCrashes++;
        this.active = null;
        this.childBroken = true;
        this.startJob(active.job);
      });
      this.child = child;
      this.childStarts++;
      return child;
    } catch {
      this.childBroken = true;
      return null;
    }
  }

  private killChild(): void {
    const child = this.child;
    this.child = null;
    if (!child) return;
    try {
      child.kill();
    } catch {
      // already gone
    }
  }
}
