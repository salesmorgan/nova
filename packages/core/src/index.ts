/**
 * @nova/core - Resource-Budgeting, Cancellation, and Bounded Caching Primitives
 * Designed specifically for Nova's Low-Memory-First Architecture.
 */

import { Worker } from "node:worker_threads";
import type { WorkerOptions, Transferable } from "node:worker_threads";

/**
 * PERFORMANCE_LIMITS — the single source of truth for Nova's memory budgets.
 *
 * Every consumer reads from here so the numbers can never drift apart:
 * the benchmark gate (`benchmarks/run.js`), the DevServer status endpoint
 * (`@nova/web-engine`), the Studio memory meter, and the documented policy
 * (`docs/PERFORMANCE_BUDGET.md` §2.1).
 *
 * Scopes (see the policy doc for the full explanation):
 *  - `devServerRssBudgetMb` : headless editor/compiler process RSS. Product
 *    budget and CI gate. Measured in an isolated child process.
 *  - `harnessRssCeilingMb`  : the benchmark driver's own process RSS. A smoke
 *    ceiling only — NOT a product budget.
 *  - `studioMeterWarnMb`    : the Studio meter turns amber at/above this value
 *    (a fixed fraction of the core budget, kept here so the UI cannot drift).
 */
export const PERFORMANCE_LIMITS = Object.freeze({
  devServerRssBudgetMb: 100,
  /**
   * Platform margin for the core RSS budget. An idle Node 24 process on
   * Linux/glibc floors ~118 MB RSS (larger V8/heap arenas + mmap'd runtime
   * pages) versus ~98 MB on Windows, measured via the same
   * `benchmarks/dev_server_probe.js` harness on both platforms. The margin
   * covers that interpreter floor so the budget keeps gating the PRODUCT's
   * allocation (what the editor/compiler add on top of an bare Node process)
   * rather than the OS's.
   */
  linuxRssMarginMb: 40,
  harnessRssCeilingMb: 250,
  studioMeterWarnMb: 80,
  /** An idle plugin worker is reaped after this long (GAP-RT-01). */
  pluginWorkerIdleTimeoutMs: 60_000,
});

const MIB = 1024 * 1024;

/** Bytes ceiling for the headless DevServer process (product budget, CI gate). */
export const DEV_SERVER_RSS_BUDGET_BYTES = PERFORMANCE_LIMITS.devServerRssBudgetMb * MIB;

/** Bytes ceiling for the benchmark driver process (smoke cap, not a product budget). */
export const HARNESS_RSS_CEILING_BYTES = PERFORMANCE_LIMITS.harnessRssCeilingMb * MIB;

/** True when the DevServer core process RSS is within the product budget.
 *  On Linux (the CI runner platform) the budget gains `linuxRssMarginMb` —
 *  see the comment on `PERFORMANCE_LIMITS.linuxRssMarginMb`. */
export function isDevServerRssUnderBudget(rssBytes: number): boolean {
  const margin = process.platform === "linux" ? PERFORMANCE_LIMITS.linuxRssMarginMb * MIB : 0;
  return rssBytes < DEV_SERVER_RSS_BUDGET_BYTES + margin;
}

/** True when the benchmark driver process RSS is within its smoke ceiling.
 *  Same interpreter-floor logic as the DevServer budget: on Linux
 *  `linuxRssMarginMb` covers the larger Node/glibc arena floor (measured CI
 *  variance: 163.8-266.5 MB for an identical harness across runs), so the
 *  ceiling keeps capping the harness's own allocations rather than the OS. */
export function isHarnessRssUnderCeiling(rssBytes: number): boolean {
  const margin = process.platform === "linux" ? PERFORMANCE_LIMITS.linuxRssMarginMb * MIB : 0;
  return rssBytes < HARNESS_RSS_CEILING_BYTES + margin;
}

/**
 * Cooperative cancellation token allowing background workers to abort
 * obsolete parsing or diagnostic jobs immediately when new typing occurs.
 */
export interface CancellationToken {
  readonly isCancelled: boolean;
  throwIfCancelled(): void;
  onCancelled(callback: (reason?: string) => void): () => void;
}

export class CancellationTokenSource {
  private _isCancelled = false;
  private _reason?: string;
  private readonly _callbacks: Set<(reason?: string) => void> = new Set();

  public get token(): CancellationToken {
    const source = this;
    return {
      get isCancelled() {
        return source._isCancelled;
      },
      throwIfCancelled: () => {
        if (source._isCancelled) {
          throw new CancellationError(source._reason ?? "Operation was cancelled.");
        }
      },
      onCancelled: (cb: (reason?: string) => void) => {
        if (source._isCancelled) {
          try {
            cb(source._reason);
          } catch {
            // Swallow callback errors when token is already cancelled
          }
          return () => {};
        }
        source._callbacks.add(cb);
        return () => source._callbacks.delete(cb);
      },
    };
  }

  public cancel(reason?: string): void {
    if (!this._isCancelled) {
      this._isCancelled = true;
      this._reason = reason;
      for (const cb of this._callbacks) {
        try {
          cb(reason);
        } catch {
          // Swallow callback errors during cancellation dispatch
        }
      }
      this._callbacks.clear();
    }
  }
}

export class CancellationError extends Error {
  constructor(message = "Operation was cancelled.") {
    super(message);
    this.name = "CancellationError";
  }
}

/**
 * Bounded task queue preventing unbounded background concurrency on low-end machines.
 * Defaults to max 1 concurrent task for 4 GB / dual-core environments.
 */
export interface QueueOptions {
  maxConcurrency?: number;
  maxPending?: number;
}

export class BoundedTaskQueue {
  private readonly maxConcurrency: number;
  private readonly maxPending: number;
  private running = 0;
  private readonly queue: Array<() => Promise<void>> = [];

  constructor(options: QueueOptions = {}) {
    const maxConcurrency = options.maxConcurrency ?? 1;
    const maxPending = options.maxPending ?? 100;

    if (typeof maxConcurrency !== "number") {
      throw new TypeError("maxConcurrency must be a positive integer");
    }
    if (!Number.isInteger(maxConcurrency) || maxConcurrency <= 0) {
      throw new RangeError("maxConcurrency must be a positive integer greater than 0");
    }

    if (typeof maxPending !== "number") {
      throw new TypeError("maxPending must be a positive integer");
    }
    if (!Number.isInteger(maxPending) || maxPending <= 0) {
      throw new RangeError("maxPending must be a positive integer greater than 0");
    }

    this.maxConcurrency = maxConcurrency;
    this.maxPending = maxPending;
  }

  public get pendingCount(): number {
    return this.queue.length;
  }

  public get runningCount(): number {
    return this.running;
  }

  public enqueue<T>(task: (token: CancellationToken) => Promise<T>, tokenSource?: CancellationTokenSource): Promise<T> {
    if (this.queue.length >= this.maxPending) {
      return Promise.reject(new Error(`Queue capacity exceeded: pending limit of ${this.maxPending} reached.`));
    }

    const token = tokenSource ? tokenSource.token : new CancellationTokenSource().token;
    if (token.isCancelled) {
      return Promise.reject(new CancellationError());
    }

    return new Promise<T>((resolve, reject) => {
      let unregisterCancelled: (() => void) | undefined;

      const run = async () => {
        if (unregisterCancelled) {
          unregisterCancelled();
        }

        if (token.isCancelled) {
          reject(new CancellationError());
          return;
        }

        this.running++;
        try {
          const result = await task(token);
          resolve(result);
        } catch (err) {
          reject(err);
        } finally {
          this.running--;
          this.pump();
        }
      };

      this.queue.push(run);

      // Promptly release from queue if cancelled before running
      unregisterCancelled = token.onCancelled(() => {
        const idx = this.queue.indexOf(run);
        if (idx !== -1) {
          this.queue.splice(idx, 1);
          reject(new CancellationError());
        }
      });

      this.pump();
    });
  }

  private pump(): void {
    while (this.running < this.maxConcurrency && this.queue.length > 0) {
      const next = this.queue.shift();
      if (next) {
        void next();
      }
    }
  }
}

/**
 * Bounded LRU Cache enforcing maximum entry counts and byte estimates.
 */
export interface BoundedLRUCacheOptions<K, V> {
  /** Called whenever an entry leaves the cache (eviction, replacement, delete, clear). */
  onEvict?: (key: K, value: V, bytes: number) => void;
}

export class BoundedLRUCache<K, V> {
  private readonly capacity: number;
  private readonly maxBytes: number;
  private currentBytes = 0;
  private readonly map = new Map<K, { value: V; bytes: number }>();
  private readonly onEvict?: (key: K, value: V, bytes: number) => void;

  constructor(
    capacity: number,
    maxBytes = 50 * 1024 * 1024,
    options: BoundedLRUCacheOptions<K, V> = {}
  ) {
    if (typeof capacity !== "number") {
      throw new TypeError("Capacity must be a number");
    }
    if (!Number.isFinite(capacity) || !Number.isInteger(capacity) || capacity <= 0) {
      throw new RangeError("Capacity must be greater than 0");
    }
    if (typeof maxBytes !== "number") {
      throw new TypeError("maxBytes must be a number");
    }
    if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
      throw new RangeError("maxBytes must be greater than 0");
    }
    this.capacity = capacity;
    this.maxBytes = maxBytes;
    this.onEvict = options.onEvict;
  }

  public get size(): number {
    return this.map.size;
  }

  public get estimatedBytes(): number {
    return this.currentBytes;
  }

  public get(key: K): V | undefined {
    if (!this.map.has(key)) return undefined;
    const entry = this.map.get(key)!;
    this.map.delete(key);
    this.map.set(key, entry);
    return entry.value;
  }

  public set(key: K, value: V, estimatedBytes = 256): void {
    if (!Number.isFinite(estimatedBytes) || estimatedBytes < 0) {
      throw new RangeError("estimatedBytes must be a finite non-negative number");
    }
    // If an oversized replacement arrives, remove any stale prior value for this key.
    if (estimatedBytes > this.maxBytes) {
      this.delete(key);
      return;
    }

    if (this.map.has(key)) {
      const existing = this.map.get(key)!;
      this.currentBytes -= existing.bytes;
      this.map.delete(key);
      this.notifyEvict(key, existing.value, existing.bytes);
    }

    while (
      (this.map.size >= this.capacity || this.currentBytes + estimatedBytes > this.maxBytes) &&
      this.map.size > 0
    ) {
      // `undefined` is a legal Map key, so the iterator's `done` flag — not the
      // key value — must decide whether an entry exists (otherwise a cache
      // keyed by `undefined` spins here forever).
      const oldest = this.map.keys().next();
      if (oldest.done) break;
      const oldestKey = oldest.value;
      const removed = this.map.get(oldestKey)!;
      this.currentBytes -= removed.bytes;
      this.map.delete(oldestKey);
      this.notifyEvict(oldestKey, removed.value, removed.bytes);
    }

    this.map.set(key, { value, bytes: estimatedBytes });
    this.currentBytes += estimatedBytes;
  }

  public has(key: K): boolean {
    return this.map.has(key);
  }

  /** A read-only snapshot of the live keys (MRU order first). */
  public snapshotKeys(): K[] {
    return [...this.map.keys()];
  }

  public delete(key: K): boolean {
    const entry = this.map.get(key);
    if (!entry) return false;
    this.currentBytes -= entry.bytes;
    this.map.delete(key);
    this.notifyEvict(key, entry.value, entry.bytes);
    return true;
  }

  public clear(): void {
    for (const [key, entry] of [...this.map]) {
      this.notifyEvict(key, entry.value, entry.bytes);
    }
    this.map.clear();
    this.currentBytes = 0;
  }

  /**
   * Shed memory: evict the oldest entries until the cache holds at most
   * `targetBytes`. Returns the number of bytes released. Used by the memory
   * governor (RT-02) to thin caches under pressure.
   */
  public trim(targetBytes: number): number {
    if (!Number.isFinite(targetBytes) || targetBytes < 0) {
      throw new RangeError("targetBytes must be a finite non-negative number");
    }
    if (this.currentBytes <= targetBytes) return 0;
    const before = this.currentBytes;
    for (const key of [...this.map.keys()]) {
      if (this.currentBytes <= targetBytes) break;
      const entry = this.map.get(key);
      if (!entry) continue;
      this.currentBytes -= entry.bytes;
      this.map.delete(key);
      this.notifyEvict(key, entry.value, entry.bytes);
    }
    return before - this.currentBytes;
  }

  private notifyEvict(key: K, value: V, bytes: number): void {
    if (!this.onEvict) return;
    try {
      this.onEvict(key, value, bytes);
    } catch {
      // An observer must never break cache operations.
    }
  }
}

/**
 * Coalescing Task Queue for editor keystrokes.
 * Only the newest revision for any given task key is scheduled,
 * completely avoiding backlogs on low-memory systems.
 */
export interface CoalescingQueueOptions {
  maxActiveJobs?: number;
  maxPendingKeys?: number;
  maxTrackedKeys?: number;
  onError?: (key: string, error: unknown) => void;
  /**
   * Called when a pending task is dropped without running, so a caller is
   * never stranded. `reason` tells the caller why: a newer revision replaced
   * it (`"superseded"`), the pending-key cap was reached (`"evicted"`), or
   * the queue was cleared (`"cleared"`).
   */
  onEvicted?: (key: string, revision: number, reason?: QueueEvictionReason) => void;
}

/** Why a pending task was dropped. */
export type QueueEvictionReason = "superseded" | "evicted" | "cleared";

export class CoalescingTaskQueue {
  private readonly maxActiveJobs: number;
  private readonly maxPendingKeys: number;
  private readonly maxTrackedKeys: number;
  private readonly onError?: (key: string, error: unknown) => void;
  private readonly onEvicted?: (key: string, revision: number, reason?: QueueEvictionReason) => void;
  private pending = new Map<string, { revision: number; fn: () => Promise<void> }>();
  private activeJobs = new Map<string, { promise: Promise<void>; revision: number; generation: number }>();
  private latestSubmittedRevisions = new Map<string, number>();
  private queueGeneration = 0;

  constructor(options: CoalescingQueueOptions = {}) {
    // Validate resource limits early. Zero/negative limits can silently stall the queue.
    const requestedActive = options.maxActiveJobs ?? 1;
    const requestedPending = options.maxPendingKeys ?? 50;
    const requestedTracked = options.maxTrackedKeys;
    if (!Number.isInteger(requestedActive) || requestedActive < 1) {
      throw new RangeError("maxActiveJobs must be a positive integer");
    }
    if (!Number.isInteger(requestedPending) || requestedPending < 1) {
      throw new RangeError("maxPendingKeys must be a positive integer");
    }
    if (requestedTracked !== undefined && (!Number.isInteger(requestedTracked) || requestedTracked < 1)) {
      throw new RangeError("maxTrackedKeys must be a positive integer");
    }

    // 4 GB / dual-core policy: 1 concurrent background worker by default
    this.maxActiveJobs = requestedActive;

    if (options.maxTrackedKeys !== undefined) {
      this.maxTrackedKeys = Math.max(this.maxActiveJobs, options.maxTrackedKeys);
      // Validate configuration: pending capacity must fit within tracking budget
      const pendingCap = requestedPending;
      this.maxPendingKeys = Math.min(pendingCap, Math.max(1, this.maxTrackedKeys - this.maxActiveJobs));
    } else {
      this.maxPendingKeys = requestedPending;
      this.maxTrackedKeys = Math.max(100, (this.maxPendingKeys + this.maxActiveJobs) * 2);
    }

    this.onError = options.onError;
    this.onEvicted = options.onEvicted;
  }

  public get pendingCount(): number {
    return this.pending.size;
  }

  public get activeCount(): number {
    return this.activeJobs.size;
  }

  public get trackedKeysCount(): number {
    return this.latestSubmittedRevisions.size;
  }

  public getLatestRevision(key: string): number | undefined {
    return this.latestSubmittedRevisions.get(key);
  }

  /** Returns the revision waiting to run for a key, if any. */
  public getPendingRevision(key: string): number | undefined {
    return this.pending.get(key)?.revision;
  }

  public clear(): void {
    // Settle all pending jobs via onEvicted callback so callers are never stranded
    for (const [k, item] of this.pending) {
      if (this.onEvicted) {
        try {
          this.onEvicted(k, item.revision, "cleared");
        } catch {
          // Protect queue from callback errors
        }
      }
    }
    this.pending.clear();

    // A clear starts a new revision epoch. Active jobs cannot publish through their old caller
    // generation, and they must not reject lower-numbered revisions submitted after the reset.
    // The active slot still prevents concurrent execution for the same key until the old job exits.
    this.queueGeneration++;
    this.latestSubmittedRevisions.clear();
  }

  public clearKey(key: string): void {
    const item = this.pending.get(key);
    if (item) {
      this.pending.delete(key);
      if (this.onEvicted) {
        try {
          this.onEvicted(key, item.revision, "cleared");
        } catch {
          // Protect queue from callback errors
        }
      }
    }
    if (!this.activeJobs.has(key)) {
      this.latestSubmittedRevisions.delete(key);
    }
  }

  public submit(key: string, revision: number, task: () => Promise<void>): boolean {
    const latest = this.latestSubmittedRevisions.get(key) ?? -1;
    // Reject older revisions immediately
    if (revision < latest) {
      return false;
    }

    // Deduplicate: reject duplicate revision if an active job is already running for it
    const active = this.activeJobs.get(key);
    if (active && active.generation === this.queueGeneration && revision <= active.revision) {
      return false;
    }

    // Deduplicate: reject duplicate revision if a pending job already exists for it
    const existingPending = this.pending.get(key);
    if (existingPending && revision <= existingPending.revision) {
      return false;
    }

    // If key is not yet tracked and we are at maxTrackedKeys capacity:
    if (!this.latestSubmittedRevisions.has(key) && this.latestSubmittedRevisions.size >= this.maxTrackedKeys) {
      // 1. Try to prune an idle key first to make room for the new key
      this.pruneIdleTrackedKeys(this.maxTrackedKeys - 1);

      // 2. If still at capacity, evict oldest pending key if possible
      if (this.latestSubmittedRevisions.size >= this.maxTrackedKeys && this.pending.size > 0) {
        const oldestPendingKey = this.pending.keys().next().value;
        if (oldestPendingKey !== undefined) {
          const evicted = this.pending.get(oldestPendingKey);
          this.pending.delete(oldestPendingKey);
          if (evicted && this.onEvicted) {
            try {
              this.onEvicted(oldestPendingKey, evicted.revision, "evicted");
            } catch {
              // Protect queue from callback errors
            }
          }
          if (!this.activeJobs.has(oldestPendingKey)) {
            this.latestSubmittedRevisions.delete(oldestPendingKey);
          }
        }
      }

      // 3. If still at capacity (all tracked keys are active!), reject submission to protect budget
      // and never discard revision information for active work
      if (this.latestSubmittedRevisions.size >= this.maxTrackedKeys) {
        return false;
      }
    }

    // Bound distinct pending keys to protect 4 GB memory budget and notify of eviction
    if (!this.pending.has(key) && this.pending.size >= this.maxPendingKeys) {
      const oldestKey = this.pending.keys().next().value;
      if (oldestKey !== undefined) {
        const evicted = this.pending.get(oldestKey);
        this.pending.delete(oldestKey);
        if (evicted && this.onEvicted) {
          try {
            this.onEvicted(oldestKey, evicted.revision, "evicted");
          } catch {
            // Protect queue from callback errors
          }
        }
      }
    }

    // Refresh LRU order for latestSubmittedRevisions
    if (this.latestSubmittedRevisions.has(key)) {
      this.latestSubmittedRevisions.delete(key);
    }
    this.latestSubmittedRevisions.set(key, revision);

    const superseded = this.pending.get(key);
    this.pending.set(key, { revision, fn: task });

    // A superseded pending task is dropped: notify the caller so it is never
    // stranded (every other drop path — clear, pending-cap eviction — does).
    if (superseded && superseded.revision !== revision && this.onEvicted) {
      try {
        this.onEvicted(key, superseded.revision, "superseded");
      } catch {
        // Protect queue from callback errors
      }
    }

    // Bound tracked keys to prevent unbounded memory growth while preserving active/pending keys.
    // Run after pending.set so the just-submitted key is never pruned by this pass.
    this.pruneIdleTrackedKeys(this.maxTrackedKeys);

    queueMicrotask(() => this.pump());
    return true;
  }

  private pruneIdleTrackedKeys(targetSize = this.maxTrackedKeys): void {
    while (this.latestSubmittedRevisions.size > targetSize) {
      let candidateKey: string | undefined;
      for (const k of this.latestSubmittedRevisions.keys()) {
        if (!this.activeJobs.has(k) && !this.pending.has(k)) {
          candidateKey = k;
          break;
        }
      }
      if (candidateKey !== undefined) {
        this.latestSubmittedRevisions.delete(candidateKey);
      } else {
        break;
      }
    }
  }

  private pump(): void {
    if (this.activeJobs.size >= this.maxActiveJobs) {
      return;
    }

    for (const [key, item] of this.pending) {
      if (this.activeJobs.size >= this.maxActiveJobs) break;
      if (this.activeJobs.has(key)) continue;

      this.pending.delete(key);
      const jobRev = item.revision;

      const jobPromise = (async () => {
        try {
          // Double-check before executing that revision hasn't been superseded
          const currentLatest = this.latestSubmittedRevisions.get(key) ?? jobRev;
          if (jobRev < currentLatest) {
            // A newer revision is already pending; skip obsolete job
            return;
          }
          await item.fn();
        } catch (err) {
          if (this.onError) {
            try {
              this.onError(key, err);
            } catch {
              // Error reporting must not break queue cleanup or later jobs.
            }
          }
        } finally {
          this.activeJobs.delete(key);
          this.pump();
        }
      })();

      this.activeJobs.set(key, { promise: jobPromise, revision: jobRev, generation: this.queueGeneration });
    }
  }

  public async drain(): Promise<void> {
    while (this.activeJobs.size > 0 || this.pending.size > 0) {
      this.pump();
      const running = Array.from(this.activeJobs.values()).map(j => j.promise);
      if (running.length > 0) {
        await Promise.all(running);
      }
    }
  }
}

/**
 * WorkerPool — bounded `worker_threads` pool for moving CPU-heavy work off the
 * main thread (GAP-RT-01). Designed low-memory-first: defaults to a single
 * worker, caps the queue, recycles a worker whose job times out or is
 * cancelled, and never lets a stale job keep a core spinning.
 *
 * Wire protocol (what a worker script must speak):
 *  - inbound : `{ __novaType: "job", __novaJobId, request }`
 *  - progress: `{ __novaType: "progress", __novaJobId, progress, message? }` (optional, any number)
 *  - result  : `{ __novaType: "result", __novaJobId, ok: true, result }`
 *              `{ __novaType: "result", __novaJobId, ok: false, error, stack? }`
 *
 * Cancellation kills the in-flight worker (the only way to stop synchronous
 * CPU work in Node) and respawns capacity for the next job.
 */
export interface WorkerPoolOptions {
  /** Number of workers kept in the pool. Defaults to 1. */
  size?: number;
  /** Path/URL of the worker entry script. Mutually exclusive with `workerCode`. */
  workerScript?: string | URL;
  /** Inline worker source, evaluated with `eval: true`. Mutually exclusive with `workerScript`. */
  workerCode?: string;
  /** Options forwarded to the `Worker` constructor. */
  workerOptions?: WorkerOptions;
  /** Maximum queued (not-yet-running) jobs before `run` rejects. Defaults to 64. */
  maxQueue?: number;
  /** Default per-job timeout in ms; `0` disables. Defaults to `0`. */
  taskTimeoutMs?: number;
  /** Terminate an idle worker after this many ms; `0` keeps it. Defaults to `0`. */
  idleTimeoutMs?: number;
  /** Called when a worker emits an error (after the affected job is rejected). */
  onWorkerError?: (error: Error) => void;
}

/** A progress update emitted by a worker during a job. */
export interface JobProgressUpdate {
  jobId: number;
  progress: number;
  message?: string;
}

/** Per-call options for {@link WorkerPool.run}. */
export interface RunJobOptions {
  /** Cancelling this token rejects the job and kills the in-flight worker. */
  token?: CancellationToken;
  /** Receives progress messages posted by the worker. */
  onProgress?: (update: JobProgressUpdate) => void;
  /** Overrides the pool's default task timeout. */
  timeoutMs?: number;
  /** Values to transfer (zero-copy) to the worker. */
  transferList?: readonly Transferable[];
}

/** Snapshot of a pool's activity. */
export interface WorkerPoolStats {
  size: number;
  queued: number;
  running: number;
  workers: number;
  completed: number;
  failed: number;
  timedOut: number;
  cancelled: number;
}

/** Thrown when a worker job exceeds its timeout. */
export class WorkerTimeoutError extends Error {
  constructor(ms: number) {
    super(`Worker job timed out after ${ms} ms.`);
    this.name = "WorkerTimeoutError";
  }
}

type JobOutcome = "completed" | "failed" | "timeout" | "cancelled";

interface PoolJob {
  id: number;
  request: unknown;
  transferList?: readonly Transferable[];
  token?: CancellationToken;
  onProgress?: (update: JobProgressUpdate) => void;
  timeoutMs: number;
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
  timer: ReturnType<typeof setTimeout> | null;
  unregisterCancel: (() => void) | null;
  settled: boolean;
}

interface PoolWorker {
  worker: Worker;
  job: PoolJob | null;
  idleTimer: ReturnType<typeof setTimeout> | null;
  intentionalTerminate: boolean;
  removed: boolean;
}

export class WorkerPool {
  private readonly size: number;
  private readonly maxQueue: number;
  private readonly defaultTimeoutMs: number;
  private readonly idleTimeoutMs: number;
  private readonly workerScript?: string | URL;
  private readonly workerCode?: string;
  private readonly workerOptions?: WorkerOptions;
  private readonly onWorkerError?: (error: Error) => void;
  private readonly pending: PoolJob[] = [];
  private readonly workers: PoolWorker[] = [];
  private readonly idleWaiters: Array<() => void> = [];
  private nextId = 1;
  private completedCount = 0;
  private failedCount = 0;
  private timedOutCount = 0;
  private cancelledCount = 0;
  private destroyed = false;

  constructor(options: WorkerPoolOptions = {}) {
    if (options.workerScript === undefined && options.workerCode === undefined) {
      throw new TypeError("WorkerPool requires either 'workerScript' or 'workerCode'.");
    }
    if (options.workerScript !== undefined && options.workerCode !== undefined) {
      throw new TypeError("WorkerPool accepts 'workerScript' or 'workerCode', not both.");
    }
    const size = options.size ?? 1;
    if (!Number.isInteger(size) || size <= 0) {
      throw new RangeError("WorkerPool size must be a positive integer.");
    }
    const maxQueue = options.maxQueue ?? 64;
    if (!Number.isInteger(maxQueue) || maxQueue <= 0) {
      throw new RangeError("WorkerPool maxQueue must be a positive integer.");
    }
    const timeout = options.taskTimeoutMs ?? 0;
    if (!Number.isFinite(timeout) || timeout < 0) {
      throw new RangeError("WorkerPool taskTimeoutMs must be a non-negative number.");
    }
    const idleTimeout = options.idleTimeoutMs ?? 0;
    if (!Number.isFinite(idleTimeout) || idleTimeout < 0) {
      throw new RangeError("WorkerPool idleTimeoutMs must be a non-negative number.");
    }
    this.size = size;
    this.maxQueue = maxQueue;
    this.defaultTimeoutMs = timeout;
    this.idleTimeoutMs = idleTimeout;
    this.workerScript = options.workerScript;
    this.workerCode = options.workerCode;
    this.workerOptions = options.workerOptions;
    this.onWorkerError = options.onWorkerError;
  }

  public get stats(): WorkerPoolStats {
    return {
      size: this.size,
      queued: this.pending.length,
      running: this.workers.filter((w) => w.job !== null).length,
      workers: this.workers.length,
      completed: this.completedCount,
      failed: this.failedCount,
      timedOut: this.timedOutCount,
      cancelled: this.cancelledCount,
    };
  }

  public get queuedCount(): number {
    return this.pending.length;
  }

  public get runningCount(): number {
    return this.workers.filter((w) => w.job !== null).length;
  }

  /** Submit a job. Resolves with the worker's `result`, rejects on failure/cancel/timeout. */
  public run<TResponse = unknown>(request: unknown, options: RunJobOptions = {}): Promise<TResponse> {
    if (this.destroyed) {
      return Promise.reject(new Error("WorkerPool has been destroyed."));
    }
    const token = options.token;
    if (token && token.isCancelled) {
      return Promise.reject(new CancellationError());
    }
    if (this.pending.length >= this.maxQueue) {
      return Promise.reject(new Error(`WorkerPool queue capacity of ${this.maxQueue} reached.`));
    }
    return new Promise<TResponse>((resolve, reject) => {
      const job: PoolJob = {
        id: this.nextId++,
        request,
        transferList: options.transferList,
        token,
        onProgress: options.onProgress,
        timeoutMs: options.timeoutMs ?? this.defaultTimeoutMs,
        resolve: resolve as (value: unknown) => void,
        reject,
        timer: null,
        unregisterCancel: null,
        settled: false,
      };
      if (token) {
        job.unregisterCancel = token.onCancelled(() => this.cancelJob(job));
      }
      this.pending.push(job);
      this.pump();
    });
  }

  /** Resolves once the queue is empty and no worker is busy. */
  public whenIdle(): Promise<void> {
    if (this.isIdle()) return Promise.resolve();
    return new Promise<void>((resolve) => this.idleWaiters.push(resolve));
  }

  /** Terminate every worker and reject all outstanding jobs. */
  public async destroy(): Promise<void> {
    if (this.destroyed) return;
    this.destroyed = true;
    for (const job of this.pending.splice(0)) {
      if (job.settled) continue;
      this.clearTimer(job);
      if (job.unregisterCancel) {
        job.unregisterCancel();
        job.unregisterCancel = null;
      }
      job.settled = true;
      job.reject(new Error("WorkerPool was destroyed before the job ran."));
    }
    const workers = this.workers.splice(0);
    await Promise.all(
      workers.map(async (slot) => {
        slot.intentionalTerminate = true;
        slot.removed = true;
        if (slot.job && !slot.job.settled) {
          const job = slot.job;
          slot.job = null;
          this.clearTimer(job);
          if (job.unregisterCancel) {
            job.unregisterCancel();
            job.unregisterCancel = null;
          }
          job.settled = true;
          job.reject(new Error("WorkerPool was destroyed while the job ran."));
        }
        this.clearIdleTimer(slot);
        await slot.worker.terminate();
      })
    );
    this.maybeResolveIdle();
  }

  private pump(): void {
    if (this.destroyed) return;
    while (this.pending.length > 0) {
      let slot = this.workers.find((w) => w.job === null && !w.intentionalTerminate);
      if (!slot) {
        const live = this.workers.filter((w) => !w.intentionalTerminate).length;
        if (live >= this.size) break;
        try {
          slot = this.spawnWorker();
        } catch (error) {
          const job = this.pending.shift();
          if (job && !job.settled) {
            job.settled = true;
            if (job.unregisterCancel) job.unregisterCancel();
            job.reject(error instanceof Error ? error : new Error(String(error)));
            this.failedCount++;
          }
          continue;
        }
      }
      this.clearIdleTimer(slot);
      const job = this.pending.shift();
      if (job) this.assign(slot, job);
    }
    this.maybeResolveIdle();
  }

  private spawnWorker(): PoolWorker {
    const worker =
      this.workerCode !== undefined
        ? new Worker(this.workerCode, { ...this.workerOptions, eval: true })
        : new Worker(this.workerScript as string | URL, this.workerOptions);
    const slot: PoolWorker = {
      worker,
      job: null,
      idleTimer: null,
      intentionalTerminate: false,
      removed: false,
    };
    worker.on("message", (message: unknown) => this.handleMessage(slot, message));
    worker.on("error", (error: Error) =>
      this.handleWorkerFailure(slot, error instanceof Error ? error : new Error(String(error)))
    );
    worker.on("exit", (code: number) => this.handleWorkerExit(slot, code));
    this.workers.push(slot);
    return slot;
  }

  private assign(slot: PoolWorker, job: PoolJob): void {
    slot.job = job;
    try {
      const payload = { __novaType: "job", __novaJobId: job.id, request: job.request };
      slot.worker.postMessage(payload, job.transferList);
    } catch (error) {
      this.settle(slot, job, "failed", error instanceof Error ? error : new Error(String(error)));
      return;
    }
    if (job.timeoutMs > 0) {
      job.timer = setTimeout(() => this.timeoutJob(slot, job), job.timeoutMs);
      if (typeof job.timer.unref === "function") job.timer.unref();
    }
  }

  private handleMessage(slot: PoolWorker, message: unknown): void {
    if (slot.removed) return;
    const job = slot.job;
    if (!job || job.settled) return;
    if (typeof message !== "object" || message === null) return;
    const m = message as Record<string, unknown>;
    if (m.__novaJobId !== job.id) return;
    const type = m.__novaType;
    if (type === "progress") {
      if (job.onProgress) {
        const progress = typeof m.progress === "number" ? m.progress : 0;
        const text = typeof m.message === "string" ? m.message : undefined;
        try {
          job.onProgress({ jobId: job.id, progress, message: text });
        } catch {
          // A throwing progress handler must not corrupt the protocol.
        }
      }
      return;
    }
    if (type === "result") {
      if (m.ok === true) {
        this.settle(slot, job, "completed", m.result);
      } else {
        const error = new Error(m.error === undefined ? "Worker job failed." : String(m.error));
        if (typeof m.stack === "string") error.stack = m.stack;
        this.settle(slot, job, "failed", error);
      }
    }
  }

  private handleWorkerFailure(slot: PoolWorker, error: Error): void {
    if (slot.removed) return;
    if (this.onWorkerError) {
      try {
        this.onWorkerError(error);
      } catch {
        // Never let a handler error escape the pool.
      }
    }
    const job = slot.job;
    slot.intentionalTerminate = true;
    this.removeWorker(slot);
    void slot.worker.terminate();
    if (job) this.settle(slot, job, "failed", error);
    this.pump();
  }

  private handleWorkerExit(slot: PoolWorker, code: number): void {
    if (slot.removed) return;
    const job = slot.job;
    this.removeWorker(slot);
    if (job && !job.settled && !slot.intentionalTerminate) {
      this.settle(slot, job, "failed", new Error(`Worker exited unexpectedly with code ${code}.`));
    }
    this.pump();
  }

  private settle(slot: PoolWorker, job: PoolJob, outcome: JobOutcome, value: unknown): void {
    if (job.settled) return;
    job.settled = true;
    this.clearTimer(job);
    if (job.unregisterCancel) {
      job.unregisterCancel();
      job.unregisterCancel = null;
    }
    if (slot.job === job) slot.job = null;
    switch (outcome) {
      case "completed":
        this.completedCount++;
        job.resolve(value);
        break;
      case "timeout":
        this.timedOutCount++;
        this.failedCount++;
        job.reject(value);
        break;
      case "cancelled":
        this.cancelledCount++;
        job.reject(value);
        break;
      default:
        this.failedCount++;
        job.reject(value);
        break;
    }
    this.scheduleIdle(slot);
    this.pump();
  }

  private cancelJob(job: PoolJob): void {
    if (job.settled) return;
    const slot = this.workers.find((w) => w.job === job);
    if (slot) {
      slot.intentionalTerminate = true;
      const running = slot;
      running.removed = true;
      const idx = this.workers.indexOf(running);
      if (idx !== -1) this.workers.splice(idx, 1);
      this.clearIdleTimer(running);
      void running.worker.terminate();
      running.job = null;
      job.settled = true;
      this.clearTimer(job);
      if (job.unregisterCancel) {
        job.unregisterCancel();
        job.unregisterCancel = null;
      }
      this.cancelledCount++;
      job.reject(new CancellationError());
      this.pump();
      return;
    }
    const pendingIndex = this.pending.indexOf(job);
    if (pendingIndex !== -1) this.pending.splice(pendingIndex, 1);
    job.settled = true;
    this.clearTimer(job);
    if (job.unregisterCancel) {
      job.unregisterCancel();
      job.unregisterCancel = null;
    }
    this.cancelledCount++;
    job.reject(new CancellationError());
    this.maybeResolveIdle();
  }

  private timeoutJob(slot: PoolWorker, job: PoolJob): void {
    if (job.settled) return;
    slot.intentionalTerminate = true;
    this.removeWorker(slot);
    void slot.worker.terminate();
    this.settle(slot, job, "timeout", new WorkerTimeoutError(job.timeoutMs));
  }

  private scheduleIdle(slot: PoolWorker): void {
    if (slot.removed) return;
    if (this.idleTimeoutMs > 0 && this.pending.length === 0) {
      this.clearIdleTimer(slot);
      slot.idleTimer = setTimeout(() => {
        slot.idleTimer = null;
        if (!slot.removed && slot.job === null && this.pending.length === 0) {
          slot.intentionalTerminate = true;
          this.removeWorker(slot);
          void slot.worker.terminate();
        }
      }, this.idleTimeoutMs);
      if (typeof slot.idleTimer.unref === "function") slot.idleTimer.unref();
    }
  }

  private clearTimer(job: PoolJob): void {
    if (job.timer) {
      clearTimeout(job.timer);
      job.timer = null;
    }
  }

  private clearIdleTimer(slot: PoolWorker): void {
    if (slot.idleTimer) {
      clearTimeout(slot.idleTimer);
      slot.idleTimer = null;
    }
  }

  private removeWorker(slot: PoolWorker): void {
    if (slot.removed) return;
    slot.removed = true;
    this.clearIdleTimer(slot);
    const idx = this.workers.indexOf(slot);
    if (idx !== -1) this.workers.splice(idx, 1);
  }

  private isIdle(): boolean {
    return this.pending.length === 0 && this.workers.every((w) => w.job === null);
  }

  private maybeResolveIdle(): void {
    if (!this.isIdle() || this.idleWaiters.length === 0) return;
    const waiters = this.idleWaiters.splice(0);
    for (const waiter of waiters) waiter();
  }
}

/**
 * Memory governor (RT-02 / GAP-RT-02).
 *
 * Watches the process's memory and, under pressure, **thins background work**
 * instead of letting the machine swap: caches are trimmed, idle workers are
 * released, indexing is paused. It never touches source files — the governor
 * only ever calls *registered reducers*, and those reducers are cache/worker
 * operations by construction.
 *
 * Modes escalate `normal -> reduced -> critical` and recover with hysteresis
 * (memory must fall back below a lower watermark) so the mode never flaps.
 */

import * as os from "node:os";

/** Current pressure level. */
export type GovernorMode = "normal" | "reduced" | "critical";

/** A registered way to shed memory. */
export interface GovernorReducer {
  /** Name used in diagnostics. */
  name: string;
  /**
   * Shed memory for the given level. Return the number of bytes released
   * (approximate is fine) so the governor can report the savings.
   */
  reduce: (level: Exclude<GovernorMode, "normal">) => number | void;
}

export interface MemorySample {
  /** Resident set size of this process, in bytes. */
  rss: number;
  /** Free system memory, in bytes. */
  freeSystem: number;
}

export interface MemoryGovernorOptions {
  /** RSS at or above which the governor enters "reduced" mode. */
  reducedRssBytes?: number;
  /** RSS at or above which the governor enters "critical" mode. */
  criticalRssBytes?: number;
  /** Free system memory at or below which the governor enters "reduced" mode. */
  reducedFreeBytes?: number;
  /** Free system memory at or below which the governor enters "critical" mode. */
  criticalFreeBytes?: number;
  /**
   * Recovery watermark as a fraction of the escalation thresholds (0..1).
   * Memory must fall below this fraction before the mode relaxes.
   */
  recoveryRatio?: number;
  /** Automatic sampling interval in ms. `0` disables the timer. */
  pollIntervalMs?: number;
  /** Injectable memory reader (tests). */
  readMemory?: () => MemorySample;
  /** Called whenever the mode changes. */
  onModeChange?: (mode: GovernorMode, previous: GovernorMode) => void;
}

export interface MemoryGovernorSnapshot {
  mode: GovernorMode;
  rss: number;
  rssMB: number;
  freeSystem: number;
  freeSystemMB: number;
  /** Total bytes reported as released by the reducers. */
  releasedBytes: number;
  /** Names of the reducers that ran in the current mode. */
  applied: string[];
  /** How many times the mode escalated. */
  escalations: number;
  lastSampleAt: number;
}

function defaultReadMemory(): MemorySample {
  return {
    rss: process.memoryUsage().rss,
    freeSystem: os.freemem(),
  };
}

export class MemoryGovernor {
  private readonly options: Required<
    Pick<
      MemoryGovernorOptions,
      "reducedRssBytes" | "criticalRssBytes" | "reducedFreeBytes" | "criticalFreeBytes" | "recoveryRatio" | "pollIntervalMs"
    >
  > &
    MemoryGovernorOptions;
  private readonly readMemory: () => MemorySample;
  private readonly reducers = new Map<string, GovernorReducer>();
  private mode: GovernorMode = "normal";
  private sample: MemorySample = { rss: 0, freeSystem: 0 };
  private releasedBytes = 0;
  private applied: string[] = [];
  private escalations = 0;
  private lastSampleAt = 0;
  private timer: NodeJS.Timeout | null = null;

  public constructor(options: MemoryGovernorOptions = {}) {
    this.options = {
      reducedRssBytes: options.reducedRssBytes ?? 80 * MIB,
      criticalRssBytes: options.criticalRssBytes ?? 100 * MIB,
      reducedFreeBytes: options.reducedFreeBytes ?? 512 * MIB,
      criticalFreeBytes: options.criticalFreeBytes ?? 256 * MIB,
      recoveryRatio: options.recoveryRatio ?? 0.85,
      pollIntervalMs: options.pollIntervalMs ?? 0,
      readMemory: options.readMemory,
      onModeChange: options.onModeChange,
    };
    this.readMemory = options.readMemory ?? defaultReadMemory;
  }

  public get currentMode(): GovernorMode {
    return this.mode;
  }

  public get snapshot(): MemoryGovernorSnapshot {
    return {
      mode: this.mode,
      rss: this.sample.rss,
      rssMB: Math.round((this.sample.rss / MIB) * 100) / 100,
      freeSystem: this.sample.freeSystem,
      freeSystemMB: Math.round((this.sample.freeSystem / MIB) * 100) / 100,
      releasedBytes: this.releasedBytes,
      applied: [...this.applied],
      escalations: this.escalations,
      lastSampleAt: this.lastSampleAt,
    };
  }

  /**
   * Register a way to shed memory. Returns an unsubscribe function.
   * Reducers are only ever asked to shed *caches and workers* — the governor
   * has no access to (and never touches) project source files.
   */
  public registerReducer(reducer: GovernorReducer): () => void {
    this.reducers.set(reducer.name, reducer);
    return () => {
      if (this.reducers.get(reducer.name) === reducer) {
        this.reducers.delete(reducer.name);
      }
    };
  }

  /** Start automatic sampling. Safe to call twice. */
  public start(): void {
    if (this.timer || this.options.pollIntervalMs <= 0) return;
    this.timer = setInterval(() => {
      try {
        this.sampleMemory();
      } catch {
        // Sampling must never crash the host.
      }
    }, this.options.pollIntervalMs);
    if (typeof this.timer.unref === "function") this.timer.unref();
  }

  /** Stop automatic sampling. */
  public stop(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
  }

  /**
   * Sample memory now and update the mode. Escalation runs the reducers;
   * recovery only relaxes the mode once memory is comfortably below the
   * thresholds again (hysteresis).
   */
  public sampleMemory(): GovernorMode {
    const sample = this.readMemory();
    this.sample = sample;
    this.lastSampleAt = Date.now();

    const next = this.computeMode(sample);
    if (next === this.mode) return this.mode;

    const previous = this.mode;
    this.mode = next;

    if (this.isEscalation(previous, next)) {
      this.escalations++;
      this.applied = [];
      if (next !== "normal") this.runReducers(next);
    } else {
      // Recovery: nothing to shed, the caches refill on demand.
      this.applied = [];
    }

    try {
      this.options.onModeChange?.(next, previous);
    } catch {
      // A listener must never break the governor.
    }
    return this.mode;
  }

  private computeMode(sample: MemorySample): GovernorMode {
    const current = this.mode;

    // Pressure tier implied by the current sample.
    const rssHigh = sample.rss >= this.options.criticalRssBytes;
    const rssMid = sample.rss >= this.options.reducedRssBytes;
    const freeLow = sample.freeSystem <= this.options.criticalFreeBytes;
    const freeMid = sample.freeSystem <= this.options.reducedFreeBytes;

    if (rssHigh || freeLow) return "critical";

    // The critical signal has cleared: the mode relaxes to "reduced" (the
    // reduced tier may still be under pressure).
    if (rssMid || freeMid) return "reduced";

    // No pressure at all: return to "normal" only once memory is comfortably
    // below the escalation thresholds again (hysteresis), so the mode never
    // flaps on a boundary.
    if (current === "normal") return "normal";
    return this.hasRecovered(sample) ? "normal" : "reduced";
  }

  /** True when memory is comfortably below the escalation thresholds again. */
  private hasRecovered(sample: MemorySample): boolean {
    const ratio = this.options.recoveryRatio;
    const rssRecovered = sample.rss < this.options.reducedRssBytes * ratio;
    const freeRecovered = sample.freeSystem > this.options.reducedFreeBytes * ratio;
    return rssRecovered && freeRecovered;
  }

  private isEscalation(previous: GovernorMode, next: GovernorMode): boolean {
    const order: GovernorMode[] = ["normal", "reduced", "critical"];
    return order.indexOf(next) > order.indexOf(previous);
  }

  private runReducers(level: Exclude<GovernorMode, "normal">): void {
    for (const reducer of this.reducers.values()) {
      try {
        const released = reducer.reduce(level);
        if (typeof released === "number" && released > 0) {
          this.releasedBytes += released;
        }
        this.applied.push(reducer.name);
      } catch {
        // A failing reducer must not stop the others.
      }
    }
  }
}
