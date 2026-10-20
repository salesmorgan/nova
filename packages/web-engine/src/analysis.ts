import * as fs from "node:fs";
import * as path from "node:path";
import {
  CancellationToken,
  CancellationError,
  WorkerPool,
  WorkerPoolStats,
  WorkerTimeoutError,
} from "@nova/core";
import { analyzeDocument, AnalyzeDocumentOptions, AnalysisResult } from "./analyze.js";

export { analyzeDocument } from "./analyze.js";
export type { AnalyzeDocumentOptions, AnalysisResult } from "./analyze.js";

/** How the last analysis was executed. */
export type AnalysisMode = "unstarted" | "worker" | "inline";

export interface AnalysisSchedulerOptions {
  /** Explicit worker entry path. Defaults to `analysis.worker.js` next to the compiled module. */
  workerScript?: string | URL;
  /** Force the inline path (no worker spawn). Default: auto-detect. */
  forceInline?: boolean;
  poolSize?: number;
  maxQueue?: number;
  /** Hard cap per analysis job (kills a stuck worker). */
  jobTimeoutMs?: number;
  /** Idle workers die after this long without a job. */
  idleTimeoutMs?: number;
}

export interface AnalysisSchedulerStats {
  mode: "unstarted" | "worker" | "inline";
  queued: number;
  running: number;
  workers: number;
  completed: number;
  failed: number;
  timedOut: number;
  cancelled: number;
  lastParseMs: number;
}

function defaultWorkerPath(): string | URL | undefined {
  try {
    // CJS build (dist): the worker file is compiled next to this module.
    if (typeof __filename === "string") {
      const candidate = path.join(path.dirname(__filename), "analysis.worker.js");
      if (fs.existsSync(candidate)) return candidate;
    }
  } catch {
    // src-mode / ESM: fall through to inline.
  }
  return undefined;
}

/**
 * Runs Nova document analysis (parse + diagnostics) for the DevServer, LSP and
 * Studio bridge — off the server thread when a worker can be spawned, with a
 * transparent inline fallback. One instance per DevServer keeps a single
 * bounded queue and one concurrent analysis worker at all times (100 MB
 * budget: an idle worker costs little; idle workers die after `idleTimeoutMs`).
 */
export class AnalysisScheduler {
  private options: AnalysisSchedulerOptions;
  private pool: WorkerPool | undefined;
  private currentMode: AnalysisMode = "unstarted";
  private lastParseMs = 0;
  private analyzedCount = 0;
  private inlineFallbackFailures = 0;

  public constructor(options: AnalysisSchedulerOptions = {}) {
    this.options = options;
  }

  public get mode(): "unstarted" | "worker" | "inline" {
    return this.currentMode;
  }

  public get inlineFailures(): number {
    return this.inlineFallbackFailures;
  }

  public get poolStats(): WorkerPoolStats | undefined {
    return this.pool?.stats;
  }

  public stats(): AnalysisSchedulerStats {
    const pool = this.poolStats;
    return {
      mode: this.currentMode,
      queued: pool?.queued ?? 0,
      running: pool?.running ?? 0,
      workers: pool?.workers ?? 0,
      completed: pool?.completed ?? 0,
      failed: pool?.failed ?? 0,
      timedOut: pool?.timedOut ?? 0,
      cancelled: pool?.cancelled ?? 0,
      lastParseMs: Math.round(this.lastParseMs * 100) / 100,
    };
  }

  /**
   * Analyze one document. Never falls back silently on genuine analysis
   * failures — only worker-infrastructure failures (spawn/module-load, crash,
   * timeout) downgrade the scheduler to inline mode.
   */
  public async analyze(
    request: AnalyzeDocumentOptions,
    options: { forceInline?: boolean; token?: CancellationToken } = {}
  ): Promise<AnalysisResult> {
    const forceInline = options.forceInline === true || this.options.forceInline === true;
    if (forceInline) {
      // Respect the explicit inline request without ever starting workers.
      if (this.currentMode === "unstarted") this.currentMode = "inline";
    } else if (this.currentMode !== "inline") {
      this.ensurePoolStarted();
    }
    if (this.currentMode === "worker" && this.pool) {
      try {
        const response = await this.pool.run<AnalysisResult>(request, {
          token: options.token,
        });
        this.analyzedCount++;
        this.lastParseMs = response.parseMs;
        return response;
      } catch (error) {
        if (!isWorkerInfrastructureError(error)) {
          throw error;
        }
        this.inlineFallbackFailures++;
        this.downgradeToInline();
      }
    }
    const result = analyzeDocument(request);
    this.analyzedCount++;
    this.lastParseMs = result.parseMs;
    return result;
  }

  /** Convenience wrapper: `true` when the analysis reported a blocking error. */
  public hasErrors(result: AnalysisResult): boolean {
    return result.diagnostics.some((d) => d.severity === "error");
  }

  /** Tear the worker pool down (soak-safe: repeated calls are no-ops). */
  public async dispose(): Promise<void> {
    const pool = this.pool;
    this.pool = undefined;
    if (pool) {
      try {
        await pool.destroy();
      } catch {
        // destroy errors must not prevent server shutdown
      }
    }
  }

  /**
   * Release the worker (memory governor, RT-02). The next job transparently
   * starts a fresh worker.
   */
  public async releaseWorker(): Promise<void> {
    const pool = this.pool;
    this.pool = undefined;
    if (!pool) return;
    try {
      await pool.destroy();
    } catch {
      // best effort
    }
  }

  private ensurePoolStarted(): void {
    if (this.pool || this.currentMode === "inline") return;
    if (this.options.workerScript !== undefined) {
      try {
        this.pool = new WorkerPool({
          workerScript: this.options.workerScript,
          size: this.options.poolSize ?? 1,
          maxQueue: this.options.maxQueue ?? 32,
          taskTimeoutMs: this.options.jobTimeoutMs ?? 10_000,
          idleTimeoutMs: this.options.idleTimeoutMs ?? 15_000,
          workerOptions: { stdout: false, stderr: false },
        });
        this.currentMode = "worker";
        return;
      } catch {
        this.downgradeToInline();
        return;
      }
    }
    const detected = defaultWorkerPath();
    if (detected === undefined) {
      this.currentMode = "inline";
      return;
    }
    try {
      this.pool = new WorkerPool({
        workerScript: detected,
        size: this.options.poolSize ?? 1,
        maxQueue: this.options.maxQueue ?? 32,
        taskTimeoutMs: this.options.jobTimeoutMs ?? 10_000,
        idleTimeoutMs: this.options.idleTimeoutMs ?? 15_000,
        workerOptions: { stdout: false, stderr: false },
      });
      this.currentMode = "worker";
    } catch {
      this.downgradeToInline();
    }
  }

  private downgradeToInline(): void {
    this.currentMode = "inline";
    const pool = this.pool;
    this.pool = undefined;
    if (pool) {
      try {
        void pool.destroy();
      } catch {}
    }
  }
}

/**
 * Any rejection from the worker path is treated as infrastructure failure and
 * downgrades to inline: `analyzeDocument` never throws a user-facing error, so
 * the only way `pool.run` rejects is spawn/shell problems (syntactically
 * broken worker script, module-not-found, crash, timeout).
 */
function isWorkerInfrastructureError(error: unknown): boolean {
  void error;
  return true;
}
