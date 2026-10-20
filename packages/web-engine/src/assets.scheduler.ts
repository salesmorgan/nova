/**
 * Asset index scheduler (GAP-RT-01 Phase C).
 *
 * The asset index hashes every file in `assets/`, which is slow for a project
 * with many assets (measured: ~370 ms for 300 assets). Doing that on the
 * DevServer's event loop blocks every other request (and the Studio polls the
 * asset panel), so the scan runs in a worker thread and the last result is
 * served stale-while-revalidate:
 *
 *  - a fresh index (younger than `maxAgeMs`) is returned immediately;
 *  - a stale index is returned immediately and a refresh is started in the
 *    background;
 *  - the first request computes the index once (in the worker, or inline if
 *    the worker cannot start).
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { WorkerPool } from "@nova/core";
import { scanAssets } from "@nova/assets";
import type { AssetIndex, AssetRecord } from "@nova/assets";

export interface AssetIndexSnapshot {
  root: string;
  assetsDir: string;
  assets: AssetRecord[];
  scannedSources: number;
  generatedAt: number;
}

export interface AssetIndexResult {
  index: AssetIndexSnapshot;
  /** True when the index is older than the configured max age. */
  stale: boolean;
  /** True while a background refresh is running. */
  refreshing: boolean;
}

export interface AssetIndexSchedulerOptions {
  /** Compiled worker entry. Defaults to `assets.worker.js` next to this module. */
  workerScript?: string;
  /** How long an index is considered fresh (ms). Default 2000. */
  maxAgeMs?: number;
  /** Force the in-process path (no worker). */
  inline?: boolean;
}

interface CacheEntry {
  index: AssetIndexSnapshot;
  fetchedAt: number;
  refreshing: boolean;
}

function defaultWorkerScript(): string | undefined {
  const candidates = [
    path.join(__dirname, "assets.worker.js"),
    path.join(__dirname, "..", "dist", "assets.worker.js"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return undefined;
}

function toSnapshot(index: AssetIndex): AssetIndexSnapshot {
  return {
    root: index.root,
    assetsDir: index.assetsDir,
    assets: index.assets,
    scannedSources: index.scannedSources,
    generatedAt: index.generatedAt,
  };
}

export class AssetIndexScheduler {
  private readonly options: AssetIndexSchedulerOptions;
  private readonly cache = new Map<string, CacheEntry>();
  private pool: WorkerPool | undefined;
  private poolBroken = false;
  private nextId = 1;
  private disposed = false;

  public constructor(options: AssetIndexSchedulerOptions = {}) {
    this.options = options;
  }

  /** Drop the cached index for a project (e.g. after an import/remove). */
  public invalidate(projectDir: string): void {
    this.cache.delete(path.resolve(projectDir));
  }

  /**
   * Return the asset index, refreshing it in the background when it is stale.
   * Never blocks on a stale index.
   */
  public async getIndex(projectDir: string): Promise<AssetIndexResult> {
    const key = path.resolve(projectDir);
    const maxAge = this.options.maxAgeMs ?? 2000;
    const entry = this.cache.get(key);

    if (entry) {
      const age = Date.now() - entry.fetchedAt;
      if (age < maxAge) {
        return { index: entry.index, stale: false, refreshing: entry.refreshing };
      }
      if (!entry.refreshing) {
        entry.refreshing = true;
        void this.refresh(key, projectDir);
      }
      return { index: entry.index, stale: true, refreshing: true };
    }

    // Cold start: compute once (off the event loop when possible).
    const index = await this.compute(projectDir);
    const fetchedAt = Date.now();
    this.cache.set(key, { index, fetchedAt, refreshing: false });
    return { index, stale: false, refreshing: false };
  }

  private async refresh(key: string, projectDir: string): Promise<void> {
    try {
      const index = await this.compute(projectDir);
      this.cache.set(key, { index, fetchedAt: Date.now(), refreshing: false });
    } catch {
      const existing = this.cache.get(key);
      if (existing) existing.refreshing = false;
    }
  }

  private async compute(projectDir: string): Promise<AssetIndexSnapshot> {
    if (!this.options.inline && !this.poolBroken) {
      const pool = this.ensurePool();
      if (pool) {
        try {
          const result = await pool.run<AssetIndexSnapshot>({ projectDir });
          return result;
        } catch {
          // Worker failure: fall back to the in-process scan.
          this.poolBroken = true;
        }
      }
    }
    return toSnapshot(scanAssets(projectDir));
  }

  private ensurePool(): WorkerPool | undefined {
    if (this.pool) return this.pool;
    const script = this.options.workerScript ?? defaultWorkerScript();
    if (!script || !fs.existsSync(script)) {
      this.poolBroken = true;
      return undefined;
    }
    try {
      this.pool = new WorkerPool({
        workerScript: script,
        size: 1,
        maxQueue: 8,
        taskTimeoutMs: 30_000,
        idleTimeoutMs: 30_000,
        workerOptions: { stdout: false, stderr: false },
      });
      return this.pool;
    } catch {
      this.poolBroken = true;
      return undefined;
    }
  }

  /** Release the worker. */
  public async dispose(): Promise<void> {
    this.disposed = true;
    this.cache.clear();
    const pool = this.pool;
    this.pool = undefined;
    if (pool) {
      try {
        await pool.destroy();
      } catch {
        // best effort
      }
    }
  }
}
