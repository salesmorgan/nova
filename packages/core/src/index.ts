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
 * Bounded LRU Cache enforcing maximum entry counts and memory safety.
 */
export class BoundedLRUCache<K, V> {
  private readonly capacity: number;
  private readonly map = new Map<K, V>();

  constructor(capacity: number) {
    if (capacity <= 0) {
      throw new Error("Capacity must be greater than 0");
    }
    this.capacity = capacity;
  }

  public get size(): number {
    return this.map.size;
  }

  public get(key: K): V | undefined {
    if (!this.map.has(key)) return undefined;
    const value = this.map.get(key)!;
    // Refresh access order
    this.map.delete(key);
    this.map.set(key, value);
    return value;
  }

  public set(key: K, value: V): void {
    if (this.map.has(key)) {
      this.map.delete(key);
    } else if (this.map.size >= this.capacity) {
      // Evict oldest item
      const oldestKey = this.map.keys().next().value;
      if (oldestKey !== undefined) {
        this.map.delete(oldestKey);
      }
    }
    this.map.set(key, value);
  }

  public has(key: K): boolean {
    return this.map.has(key);
  }

  public clear(): void {
    this.map.clear();
  }
}
