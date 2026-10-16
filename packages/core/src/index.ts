/**
 * @nova/core - Resource-Budgeting, Cancellation, and Bounded Caching Primitives
 * Designed specifically for Nova's Low-Memory-First Architecture.
 */

/**
 * Cooperative cancellation token allowing background workers to abort
 * obsolete parsing or diagnostic jobs immediately when new typing occurs.
 */
export interface CancellationToken {
  readonly isCancelled: boolean;
  throwIfCancelled(): void;
  onCancelled(callback: () => void): () => void;
}

export class CancellationTokenSource {
  private _isCancelled = false;
  private readonly _callbacks: Set<() => void> = new Set();

  public get token(): CancellationToken {
    return {
      isCancelled: this._isCancelled,
      throwIfCancelled: () => {
        if (this._isCancelled) {
          throw new CancellationError("Operation was cancelled.");
        }
      },
      onCancelled: (cb: () => void) => {
        if (this._isCancelled) {
          cb();
          return () => {};
        }
        this._callbacks.add(cb);
        return () => this._callbacks.delete(cb);
      },
    };
  }

  public cancel(): void {
    if (!this._isCancelled) {
      this._isCancelled = true;
      for (const cb of this._callbacks) {
        try {
          cb();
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
}

export class BoundedTaskQueue {
  private readonly maxConcurrency: number;
  private running = 0;
  private readonly queue: Array<() => Promise<void>> = [];

  constructor(options: QueueOptions = {}) {
    this.maxConcurrency = options.maxConcurrency ?? 1;
  }

  public get pendingCount(): number {
    return this.queue.length;
  }

  public get runningCount(): number {
    return this.running;
  }

  public enqueue<T>(task: (token: CancellationToken) => Promise<T>, tokenSource?: CancellationTokenSource): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const run = async () => {
        const token = tokenSource ? tokenSource.token : new CancellationTokenSource().token;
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
export class BoundedLRUCache<K, V> {
  private readonly capacity: number;
  private readonly maxBytes: number;
  private currentBytes = 0;
  private readonly map = new Map<K, { value: V; bytes: number }>();

  constructor(capacity: number, maxBytes = 50 * 1024 * 1024) {
    if (capacity <= 0) {
      throw new Error("Capacity must be greater than 0");
    }
    this.capacity = capacity;
    this.maxBytes = maxBytes;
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
    if (this.map.has(key)) {
      const existing = this.map.get(key)!;
      this.currentBytes -= existing.bytes;
      this.map.delete(key);
    } else {
      while (
        (this.map.size >= this.capacity || this.currentBytes + estimatedBytes > this.maxBytes) &&
        this.map.size > 0
      ) {
        const oldestKey = this.map.keys().next().value;
        if (oldestKey !== undefined) {
          const removed = this.map.get(oldestKey)!;
          this.currentBytes -= removed.bytes;
          this.map.delete(oldestKey);
        }
      }
    }
    this.map.set(key, { value, bytes: estimatedBytes });
    this.currentBytes += estimatedBytes;
  }

  public has(key: K): boolean {
    return this.map.has(key);
  }

  public clear(): void {
    this.map.clear();
    this.currentBytes = 0;
  }
}

/**
 * Coalescing Task Queue for editor keystrokes.
 * Only the newest revision for any given task key is scheduled,
 * completely avoiding backlogs on low-memory systems.
 */
export class CoalescingTaskQueue {
  private pending = new Map<string, { revision: number; fn: () => Promise<void> }>();
  private activeJobs = new Map<string, Promise<void>>();

  public submit(key: string, revision: number, task: () => Promise<void>): void {
    const existing = this.pending.get(key);
    if (!existing || revision >= existing.revision) {
      this.pending.set(key, { revision, fn: task });
      queueMicrotask(() => this.trigger(key));
    }
  }

  private trigger(key: string): void {
    if (this.activeJobs.has(key)) {
      return;
    }

    const job = async () => {
      while (this.pending.has(key)) {
        const item = this.pending.get(key)!;
        this.pending.delete(key);
        try {
          await item.fn();
        } catch {
          // Swallow task error to allow subsequent revisions to proceed
        }
      }
      this.activeJobs.delete(key);
    };

    const promise = job();
    this.activeJobs.set(key, promise);
  }

  public async drain(): Promise<void> {
    while (this.activeJobs.size > 0 || this.pending.size > 0) {
      const running = Array.from(this.activeJobs.values());
      if (running.length > 0) {
        await Promise.all(running);
      }
      if (this.pending.size > 0) {
        for (const k of Array.from(this.pending.keys())) {
          this.trigger(k);
        }
      }
    }
  }
}
