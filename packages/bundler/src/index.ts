/**
 * @nova/bundler — esbuild-driven bundling of TS/TSX/JS island files into
 * content-addressed project assets.
 *
 * The bundler owns the policy (one content-hash cache, cancellation,
 * deterministic output) while esbuild does the actual compile. Outputs are
 * returned as bytes so the caller — {@link importAsset} in the project's
 * asset store — decides where they land. No bundler output ever leaks into
 * the source tree, and identical inputs always produce identical bytes, so
 * repeated builds are cache hits.
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import * as esbuild from "esbuild";
import {
  BoundedLRUCache,
  CancellationToken,
  JobProgressUpdate,
} from "@nova/core";

/** Options for {@link Bundler}. */
export interface BundlerOptions {
  /** The esbuild module path. Defaults to resolving `esbuild` from node_modules. */
  esbuildPath?: string;
  /** Max concurrent bundle jobs. Defaults to 1. */
  maxConcurrentJobs?: number;
  /** Per-job timeout in ms; `0` disables. */
  timeoutMs?: number;
  /** Content-hash cache size in entries. Defaults to 64. */
  cacheCapacity?: number;
  /** Content-hash cache size in bytes. Defaults to 32 MB. */
  cacheBytes?: number;
}

/** A bundle job submitted to the bundler. */
export interface BundleJob {
  /** Operation id, e.g. `"bundle.entry"`. */
  kind: string;
  /** Absolute path to the entry file. */
  entry: string;
  /** Bundle parameters; must be JSON-serializable (they form the cache key). */
  params?: BundleParams;
  /** Cancelling this token aborts the job before esbuild starts. */
  token?: CancellationToken;
  /** Receives progress updates. */
  onProgress?: (update: JobProgressUpdate) => void;
}

/** Parameters controlling how a bundle is produced. */
export interface BundleParams {
  /** Output module format: `esm` (default), `cjs` or `iife`. */
  format?: "esm" | "cjs" | "iife";
  /** esbuild target, e.g. `"es2020"`, `"es2022"`, `"chrome120"`. */
  target?: string;
  /** Minify the output. Defaults to false. */
  minify?: boolean;
  /** Generate an inline source map. Defaults to false. */
  sourcemap?: boolean;
  /** Global defines substituted into the bundle source. */
  define?: Record<string, string>;
  /** Module paths excluded from bundling (left as `import`/`require`). */
  external?: string[];
  /** esbuild loaders keyed by extension, e.g. `{ ".tsx": "tsx" }`. */
  loader?: Record<string, string>;
  /** Subdirectory name used when naming multi-file outputs. */
  outdir?: string;
  /** Output file name for single-file bundles. */
  name?: string;
}

/** Bundle metadata (entry, timings, warnings, metafile). */
export interface BundleMeta {
  entry: string;
  durationMs: number;
  warnings: string[];
  errors: string[];
  metafile?: unknown;
}

/** The product of a bundle job. */
export interface BundleOutput {
  /** The primary output file's bytes. */
  bytes: Uint8Array;
  /** The module format used. */
  format: string;
  /** Content hash (SHA-256) of the primary output. */
  hash: string;
  /** Whether this result was served from the cache. */
  cached: boolean;
  /** All output files, keyed by their output file name. */
  files: Record<string, Uint8Array>;
  /** Bundle metadata (entry, timings, warnings, metafile). */
  meta?: BundleMeta;
}

/** A pending job in the concurrency queue. */
interface QueuedJob {
  job: BundleJob;
  resolve: (value: BundleOutput) => void;
  reject: (reason?: unknown) => void;
}

/**
 * The bundler. Runs esbuild in-process with a bounded concurrency queue and
 * a content-hash cache so repeated builds of the same inputs are instant.
 */
export class Bundler {
  private readonly esbuildPath: string;
  private cache: BoundedLRUCache<string, BundleOutput>;
  private readonly timeoutMs: number;
  private readonly concurrency: number;
  private active = 0;
  private readonly queue: QueuedJob[] = [];

  constructor(options: BundlerOptions = {}) {
    let esbuildModule: typeof esbuild;
    try {
      esbuildModule = require("esbuild") as typeof esbuild;
    } catch {
      throw new Error(
        "esbuild is not installed. Add it to the project: `pnpm add -w esbuild`"
      );
    }
    void esbuildModule; // esbuild is imported at the top; this guards the resolve
    this.esbuildPath = options.esbuildPath ?? require.resolve("esbuild");
    this.timeoutMs = options.timeoutMs ?? 0;
    this.concurrency = options.maxConcurrentJobs ?? 1;
    this.cacheCap = options.cacheCapacity ?? 64;
    this.cacheBytes = options.cacheBytes ?? 32 * 1024 * 1024;
    this.cache = new BoundedLRUCache<string, BundleOutput>(this.cacheCap, this.cacheBytes);
  }

  /** Current cache snapshot (entries + estimated bytes). */
  public getStats(): { entries: number; estimatedBytes: number } {
    return { entries: this.cache.size, estimatedBytes: this.cache.estimatedBytes };
  }

  /** Drop every cached bundle. */
  public clearCache(): void {
    this.cache = new BoundedLRUCache<string, BundleOutput>(this.cacheCap, this.cacheBytes);
  }

  private readonly cacheCap: number;
  private readonly cacheBytes: number;

  /** Bundle `job.entry` through esbuild, returning content-addressed bytes. */
  public async bundle(job: BundleJob): Promise<BundleOutput> {
    job.token?.throwIfCancelled();

    // Enforce max concurrency with a FIFO queue.
    if (this.active >= this.concurrency) {
      await new Promise<BundleOutput>((resolve, reject) => {
        this.queue.push({ job, resolve, reject });
      });
      job.token?.throwIfCancelled();
    }
    this.active++;
    try {
      return await this.runBundle(job);
    } finally {
      this.active--;
      const next = this.queue.shift();
      if (next) {
        this.active++;
        void this.runBundle(next.job).then(next.resolve, next.reject).finally(() => {
          this.active--;
          const n2 = this.queue.shift();
          if (n2) {
            this.active++;
            void this.runBundle(n2.job).then(n2.resolve, n2.reject);
          }
        });
      }
    }
  }

  private async runBundle(job: BundleJob): Promise<BundleOutput> {
    const start = Date.now();
    const entryAbs = path.resolve(job.entry);

    let entryBytes: Uint8Array;
    try {
      entryBytes = new Uint8Array(fs.readFileSync(entryAbs));
    } catch {
      throw new Error(`Bundle entry not found: ${job.entry}`);
    }

    job.token?.throwIfCancelled();

    const params = job.params ?? {};
    const paramsKey = JSON.stringify({
      format: params.format,
      target: params.target,
      minify: params.minify,
      sourcemap: params.sourcemap,
      define: params.define,
      external: params.external,
      loader: params.loader,
    });
    const cacheKey = `${hashBytes(entryBytes)}:${hashBytes(
      new TextEncoder().encode(paramsKey)
    )}`;

    const cached = this.cache.get(cacheKey);
    if (cached) {
      job.onProgress?.({ jobId: 0, progress: 1, message: "bundle from cache" });
      return { ...cached, cached: true, bytes: new Uint8Array(cached.bytes) };
    }

    job.token?.throwIfCancelled();

    let result: esbuild.BuildResult;
    try {
      result = await esbuild.build({
        entryPoints: [entryAbs],
        bundle: true,
        write: false,
        // CSS entries compile natively (the format option is JS-only) and
        // produce a single minified .css output.
        format: entryAbs.toLowerCase().endsWith(".css") ? undefined : (params.format ?? "esm"),
        target: params.target ?? undefined,
        minify: params.minify ?? false,
        sourcemap: params.sourcemap ?? false,
        define: params.define,
        external: params.external,
        loader: params.loader as esbuild.BuildOptions["loader"],
        metafile: true,
        treeShaking: true,
        logLevel: "silent",
      });
    } catch (err) {
      throw new Error(
        `Bundle failed for '${job.entry}': ${err instanceof Error ? err.message : String(err)}`
      );
    }

    job.token?.throwIfCancelled();

    const outputFiles = result.outputFiles ?? [];
    if (outputFiles.length === 0) {
      throw new Error(`Bundle '${job.entry}' produced no output.`);
    }

    const primary = outputFiles[0];
    const bytes = new Uint8Array(primary.contents);
    const hash = hashBytes(bytes);

    const files: Record<string, Uint8Array> = {};
    for (const file of outputFiles) {
      files[path.basename(file.path)] = new Uint8Array(file.contents);
    }

    const meta: BundleMeta = {
      entry: entryAbs,
      durationMs: Date.now() - start,
      warnings: result.warnings.map((w) => w.text),
      errors: result.errors.map((e) => e.text),
    };
    if (result.metafile) {
      meta.metafile = result.metafile;
    }

    const output: BundleOutput = {
      bytes,
      format: params.format ?? "esm",
      hash,
      cached: false,
      meta,
      files,
    };

    this.cache.set(cacheKey, output, bytes.byteLength);
    job.onProgress?.({ jobId: 0, progress: 1, message: "bundled" });
    return output;
  }
}

/** Convenience factory. */
export function createBundler(options: BundlerOptions = {}): Bundler {
  return new Bundler(options);
}

/** Hash a byte array with SHA-256 (re-exported for callers building cache keys). */
export function hashBytes(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}
