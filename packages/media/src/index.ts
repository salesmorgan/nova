/**
 * @nova/media — the MediaEngine.
 *
 * A bounded, cached, cancellable runner for image/video jobs. The engine owns
 * the *policy* (one governor across every backend, a content-hash cache, cancel
 * propagation) while the actual work is delegated to a {@link JobBackend}:
 *
 *  - {@link WorkerJobBackend} — `worker_threads` (via `@nova/core` `WorkerPool`)
 *    for pure-JS / WASM / native-addon-in-thread work (`sharp`, SVG trace, LQIP).
 *  - (planned) a process backend spawning FFmpeg with argument arrays for codecs.
 *
 * Keeping the engine backend-agnostic means the same cache/governor/cancel rules
 * apply to every kind of media job, and native dependencies stay out of the
 * render core (they are only loaded inside a worker script a caller supplies).
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import type { Transferable } from "node:worker_threads";
import {
  BoundedLRUCache,
  CancellationToken,
  CancellationError,
  JobProgressUpdate,
  WorkerPool,
} from "@nova/core";
import { ProcessJobBackend, createFfmpegPlanner } from "./process.js";
import { getImageWorkerCode, getImageWorkerScriptPath } from "./image.worker.code.js";

export * from "./process.js";
// MED-03 (F-51): the background-removal adapter surface. Nova owns the
// contract, the registry and the errors; a model runtime (rembg) or an API
// adapter may be registered by the CLI/Studio/project, and the built-in
// chroma fill ("builtin-chroma") is always there - no Python, no installs.
export * from "./cutout.js";
export * from "./rembg.js";
export * from "./chroma-cutout.js";
import { registerBackgroundRemovalAdapter } from "./cutout.js";
import { BUILTIN_CHROMA_ADAPTER } from "./chroma-cutout.js";
import { getBackgroundRemovalAdapter as hasBackgroundRemovalAdapter } from "./cutout.js";
if (!hasBackgroundRemovalAdapter(BUILTIN_CHROMA_ADAPTER.id)) {
  registerBackgroundRemovalAdapter(BUILTIN_CHROMA_ADAPTER);
}
export { getImageWorkerCode, getImageWorkerScriptPath } from "./image.worker.code.js";

/** A media job submitted to the engine. `input` bytes are the raw source. */
export interface MediaJob {
  /** Operation id, e.g. `"image.downscale"`. Backends dispatch on this. */
  kind: string;
  /** Source bytes. */
  input: Uint8Array;
  /** Operation parameters; must be JSON-serializable (they form the cache key). */
  params?: Record<string, unknown>;
  /** Cancelling this token aborts the job (kills the worker / child process). */
  token?: CancellationToken;
  /** Receives progress updates from the backend. */
  onProgress?: (update: JobProgressUpdate) => void;
  /** Transfer the input buffer (zero-copy) to a worker instead of copying it. */
  transferInput?: boolean;
}

/** The product of a media job. */
export interface MediaOutput {
  bytes: Uint8Array;
  /** Output format tag, e.g. `"rgba"`, `"webp"`, `"mp4"`. */
  format: string;
  width?: number;
  height?: number;
  meta?: Record<string, unknown>;
  /**
   * The files of a multi-file output (an adaptive stream), keyed by their
   * path relative to the output root. Empty for a single-file job.
   */
  files?: Record<string, Uint8Array>;
}

/**
 * One rendition of an adaptive stream: a width and the bitrate it is encoded
 * at. The player picks the rendition that fits the connection.
 */
export interface VideoRendition {
  /** The width of the rendition in pixels. */
  width: number;
  /** The target video bitrate in kbps. */
  bitrateKbps?: number;
}

/** The adaptive-stream formats Nova can package. */
export type AdaptiveStreamFormat = "hls" | "dash";

/** The default rendition ladder (1080p → 360p). */
export const DEFAULT_VIDEO_RENDITIONS: readonly VideoRendition[] = Object.freeze([
  { width: 1920, bitrateKbps: 5000 },
  { width: 1280, bitrateKbps: 2800 },
  { width: 854, bitrateKbps: 1400 },
  { width: 640, bitrateKbps: 800 },
]);

/**
 * The target bitrate of a rendition.
 *
 * Without an explicit bitrate the value is interpolated from the default
 * ladder, so a rendition that is not on the ladder still gets a sensible
 * bitrate (and the ladder's own values stay the reference).
 */
export function renditionBitrateKbps(rendition: VideoRendition): number {
  if (typeof rendition.bitrateKbps === "number" && rendition.bitrateKbps > 0) {
    return Math.round(rendition.bitrateKbps);
  }
  const ladder = [...DEFAULT_VIDEO_RENDITIONS].sort((a, b) => a.width - b.width);
  const width = rendition.width;
  if (width <= 0) return 300;

  const smallest = ladder[0];
  const largest = ladder[ladder.length - 1];
  if (width <= smallest.width) {
    // Below the ladder: scale the smallest entry down linearly.
    return Math.max(150, Math.round(((smallest.bitrateKbps ?? 800) * width) / smallest.width));
  }
  if (width >= largest.width) {
    // Above the ladder: the number of pixels grows with the square, so the
    // bitrate does too.
    const factor = (width * width) / (largest.width * largest.width);
    return Math.round((largest.bitrateKbps ?? 5000) * factor);
  }
  for (let index = 0; index < ladder.length - 1; index++) {
    const low = ladder[index];
    const high = ladder[index + 1];
    if (width >= low.width && width <= high.width) {
      const ratio = (width - low.width) / (high.width - low.width);
      const lowBitrate = low.bitrateKbps ?? 800;
      const highBitrate = high.bitrateKbps ?? 5000;
      return Math.round(lowBitrate + ratio * (highBitrate - lowBitrate));
    }
  }
  return 1000;
}

/**
 * The renditions that can actually be produced from a source of the given
 * width: a rendition wider than the source would only upscale it.
 */
export function renditionsForWidth(
  renditions: readonly VideoRendition[],
  sourceWidth: number
): VideoRendition[] {
  if (!Number.isFinite(sourceWidth) || sourceWidth <= 0) return [...renditions];
  const usable = renditions.filter((rendition) => rendition.width <= sourceWidth);
  // A source narrower than every rendition still gets the largest one below
  // its own width - or, when it is narrower than all of them, the smallest.
  if (usable.length > 0) return usable;
  return [renditions[renditions.length - 1]];
}

/** A pluggable execution backend. */
export interface JobBackend {
  readonly name: string;
  /** Concurrency this backend can sustain (used as the governor default). */
  readonly maxConcurrency: number;
  run(job: MediaJob): Promise<MediaOutput>;
  /** Release workers/processes. Idempotent. */
  close(): Promise<void>;
}

/** One route of a {@link RoutedBackend}. */
export interface MediaBackendRoute {
  /** Decides whether this route handles a job kind. */
  match: (kind: string) => boolean;
  /**
   * Creates the backend. It is called on the first matching job, so a route
   * whose dependency is missing never breaks the other routes (a project
   * without `sharp` can still transcode a video).
   */
  create: () => JobBackend;
}

/**
 * A backend that routes each job to the backend that can run it.
 *
 * The image jobs need a worker thread (a native addon) and the video jobs
 * need a child process (FFmpeg). Both belong to **one** engine, so they share
 * one governor - one concurrency and memory budget - and one content-hash
 * cache, exactly as the media design requires.
 */
export class RoutedBackend implements JobBackend {
  public readonly name = "routed";
  private readonly backends = new Map<MediaBackendRoute, JobBackend>();

  constructor(private readonly routes: readonly MediaBackendRoute[]) {}

  get maxConcurrency(): number {
    let max = 1;
    for (const backend of this.backends.values()) {
      max = Math.max(max, backend.maxConcurrency);
    }
    return max;
  }

  async run(job: MediaJob): Promise<MediaOutput> {
    const route = this.routes.find((candidate) => candidate.match(job.kind));
    if (!route) {
      throw new Error(`No backend can run the media kind '${job.kind}'.`);
    }
    let backend = this.backends.get(route);
    if (!backend) {
      backend = route.create();
      this.backends.set(route, backend);
    }
    return backend.run(job);
  }

  async close(): Promise<void> {
    const backends = [...this.backends.values()];
    this.backends.clear();
    for (const backend of backends) {
      await backend.close();
    }
  }
}

export interface MediaEngineOptions {
  backend: JobBackend;
  /** Cache entry cap. Defaults to 256. */
  cacheCapacity?: number;
  /** Cache byte cap. Defaults to 64 MiB. */
  cacheBytes?: number;
  /** Max jobs running at once across all backends. Defaults to `backend.maxConcurrency`. */
  maxConcurrentJobs?: number;
  /** Max input bytes in flight. Defaults to 256 MiB. */
  maxInFlightBytes?: number;
}

export interface MediaEngineStats {
  backend: string;
  running: number;
  queued: number;
  inFlightBytes: number;
  completed: number;
  failed: number;
  cacheHits: number;
  cacheEntries: number;
  cacheBytes: number;
}

// ---------------------------------------------------------------------------
// Governor — one concurrency + memory budget shared by every backend.
// ---------------------------------------------------------------------------

interface GovernorWaiter {
  bytes: number;
  resolve: () => void;
  reject?: (error: unknown) => void;
}

class Governor {
  private active = 0;
  private activeBytes = 0;
  private readonly waiters: GovernorWaiter[] = [];

  constructor(
    private readonly maxConcurrency: number,
    private readonly maxBytes: number
  ) {}

  get running(): number {
    return this.active;
  }

  get inFlightBytes(): number {
    return this.activeBytes;
  }

  get queued(): number {
    return this.waiters.length;
  }

  /**
   * Wait for a slot. If a cancellation token is supplied, the wait is
   * abandoned as soon as the token is cancelled (the caller is rejected
   * immediately instead of when a slot happens to free up).
   */
  acquire(bytes: number, token?: CancellationToken): Promise<void> {
    if (token?.isCancelled) {
      return Promise.reject(new CancellationError("Media job cancelled before it started."));
    }
    if (this.canAdmit(bytes)) {
      this.active++;
      this.activeBytes += bytes;
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const waiter: GovernorWaiter = { bytes, resolve, reject };
      this.waiters.push(waiter);
      if (!token) return;
      const unsubscribe = token.onCancelled(() => {
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) this.waiters.splice(index, 1);
        unsubscribe();
        reject(new CancellationError("Media job cancelled while queued."));
      });
    });
  }

  release(bytes: number): void {
    this.active = Math.max(0, this.active - 1);
    this.activeBytes = Math.max(0, this.activeBytes - bytes);
    this.pump();
  }

  private canAdmit(bytes: number): boolean {
    if (this.active >= this.maxConcurrency) return false;
    if (this.activeBytes + bytes > this.maxBytes) {
      // Never deadlock the pool on an oversized job: admit it whenever nothing is
      // currently running, even if other (oversized) jobs are already waiting.
      // Comparing against `waiters.length` here would deadlock, because `pump`
      // calls `canAdmit` while the waiter being tested is still in the queue.
      return this.active === 0;
    }
    return true;
  }

  private pump(): void {
    let i = 0;
    while (i < this.waiters.length) {
      const waiter = this.waiters[i];
      if (this.canAdmit(waiter.bytes)) {
        this.waiters.splice(i, 1);
        this.active++;
        this.activeBytes += waiter.bytes;
        waiter.resolve();
      } else {
        i++;
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Content-hash cache
// ---------------------------------------------------------------------------

function stableStringify(value: unknown): string {
  // JSON.stringify has two lossy cases: object properties set to `undefined`
  // are dropped entirely, and NaN/Infinity serialize as `null`. Both collide
  // with legitimately different param objects, so serialize explicitly with
  // distinct sentinel encodings for each special value.
  let out = "";
  const encode = (val: unknown): void => {
    if (val === undefined) {
      out += "\u0000undef";
      return;
    }
    if (typeof val === "number") {
      if (Number.isNaN(val)) {
        out += "\u0000nan";
      } else if (val === Infinity) {
        out += "\u0000inf";
      } else if (val === -Infinity) {
        out += "\u0000-inf";
      } else {
        out += String(val);
      }
      return;
    }
    if (val === null || typeof val !== "object") {
      out += JSON.stringify(val);
      return;
    }
    if (Array.isArray(val)) {
      out += "[";
      for (let i = 0; i < val.length; i++) {
        if (i > 0) out += ",";
        encode(val[i]);
      }
      out += "]";
      return;
    }
    // Non-plain objects (Date, RegExp, Map, class instances) have no
    // enumerable own keys, so encoding them as `{}` would make different
    // values collide. Give them a type tag (plus their JSON form or their own
    // enumerable state) so the key stays distinct.
    const proto = Object.getPrototypeOf(val);
    const isPlain = proto === Object.prototype || proto === null;
    if (!isPlain) {
      const tag = Object.prototype.toString.call(val);
      const json = (val as { toJSON?: () => unknown }).toJSON;
      out += tag;
      out += "(";
      if (typeof json === "function") {
        try {
          encode(json.call(val));
        } catch {
          out += "?";
        }
      } else {
        out += "{";
        let firstState = true;
        for (const key of Object.keys(val as Record<string, unknown>).sort()) {
          if (!firstState) out += ",";
          firstState = false;
          out += `${JSON.stringify(key)}:`;
          encode((val as Record<string, unknown>)[key]);
        }
        out += "}";
      }
      out += ")";
      return;
    }
    out += "{";
    let first = true;
    for (const key of Object.keys(val as Record<string, unknown>).sort()) {
      if (!first) out += ",";
      first = false;
      out += `${JSON.stringify(key)}:`;
      encode((val as Record<string, unknown>)[key]);
    }
    out += "}";
  };
  encode(value);
  return out;
}

/** Byte-bounded LRU cache of media outputs, keyed by content hash. */
export class MediaCache {
  private readonly lru: BoundedLRUCache<string, MediaOutput>;

  constructor(capacity = 256, maxBytes = 64 * 1024 * 1024) {
    this.lru = new BoundedLRUCache(capacity, maxBytes);
  }

  /** Deterministic key over `(kind, params, input bytes)` — param order irrelevant. */
  static key(kind: string, params: Record<string, unknown> | undefined, input: Uint8Array): string {
    const hash = createHash("sha256");
    hash.update(kind);
    hash.update("\u0000");
    hash.update(stableStringify(params ?? {}));
    hash.update("\u0000");
    hash.update(input);
    return hash.digest("hex");
  }

  get(key: string): MediaOutput | undefined {
    return this.lru.get(key);
  }

  set(key: string, output: MediaOutput): void {
    this.lru.set(key, output, output.bytes.byteLength + key.length);
  }

  clear(): void {
    this.lru.clear();
  }

  get entries(): number {
    return this.lru.size;
  }

  get bytes(): number {
    return this.lru.estimatedBytes;
  }
}

// ---------------------------------------------------------------------------
// Engine
// ---------------------------------------------------------------------------

export class MediaEngine {
  private readonly backend: JobBackend;
  private readonly cache: MediaCache;
  private readonly governor: Governor;
  private closed = false;
  private completedCount = 0;
  private failedCount = 0;
  private cacheHits = 0;

  constructor(options: MediaEngineOptions) {
    this.backend = options.backend;
    const concurrency = options.maxConcurrentJobs ?? this.backend.maxConcurrency;
    if (!Number.isInteger(concurrency) || concurrency <= 0) {
      throw new RangeError("MediaEngine maxConcurrentJobs must be a positive integer.");
    }
    const maxBytes = options.maxInFlightBytes ?? 256 * 1024 * 1024;
    if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
      throw new RangeError("MediaEngine maxInFlightBytes must be a positive number.");
    }
    this.governor = new Governor(concurrency, maxBytes);
    this.cache = new MediaCache(options.cacheCapacity ?? 256, options.cacheBytes ?? 64 * 1024 * 1024);
  }

  get stats(): MediaEngineStats {
    return {
      backend: this.backend.name,
      running: this.governor.running,
      queued: this.governor.queued,
      inFlightBytes: this.governor.inFlightBytes,
      completed: this.completedCount,
      failed: this.failedCount,
      cacheHits: this.cacheHits,
      cacheEntries: this.cache.entries,
      cacheBytes: this.cache.bytes,
    };
  }

  /**
   * Drop the cached results and return how many bytes were released.
   *
   * The memory governor calls this under pressure: the cache holds the
   * encoded results of every media job, and they can be reproduced.
   */
  clearCache(): number {
    const released = this.cache.bytes;
    this.cache.clear();
    return released;
  }

  /** Run a media job, served from cache when an identical job already succeeded. */
  async run(job: MediaJob): Promise<MediaOutput> {
    if (this.closed) throw new Error("MediaEngine is closed.");
    if (job.token?.isCancelled) throw new CancellationError();

    const key = MediaCache.key(job.kind, job.params, job.input);
    const cached = this.cache.get(key);
    if (cached) {
      this.cacheHits++;
      return cached;
    }

    const bytes = job.input.byteLength;
    await this.governor.acquire(bytes, job.token);
    try {
      if (job.token?.isCancelled) throw new CancellationError();
      const output = await this.backend.run(job);
      this.cache.set(key, output);
      this.completedCount++;
      return output;
    } catch (error) {
      this.failedCount++;
      throw error;
    } finally {
      this.governor.release(bytes);
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.backend.close();
  }
}

// ---------------------------------------------------------------------------
// Worker backend (worker_threads via @nova/core WorkerPool)
// ---------------------------------------------------------------------------

export interface WorkerJobBackendOptions {
  /** Worker entry script. Mutually exclusive with `workerCode`. */
  workerScript?: string | URL;
  /** Inline worker source (evaluated). Mutually exclusive with `workerScript`. */
  workerCode?: string;
  /** Pool size. Defaults to 1 (low-memory-first). */
  workers?: number;
  maxQueue?: number;
  taskTimeoutMs?: number;
  idleTimeoutMs?: number;
  onWorkerError?: (error: Error) => void;
}

interface WorkerMediaResult {
  output: Uint8Array | ArrayBuffer | string;
  format?: string;
  width?: number;
  height?: number;
  meta?: Record<string, unknown>;
}

function normalizeWorkerOutput(result: unknown): MediaOutput {
  if (!result || typeof result !== "object") {
    throw new Error("Media worker returned no output.");
  }
  const r = result as WorkerMediaResult;
  let bytes: Uint8Array;
  if (typeof r.output === "string") {
    bytes = new Uint8Array(Buffer.from(r.output, "base64"));
  } else if (r.output instanceof ArrayBuffer) {
    bytes = new Uint8Array(r.output);
  } else if (r.output instanceof Uint8Array) {
    bytes = r.output;
  } else {
    throw new Error("Media worker output must be a Uint8Array, ArrayBuffer, or base64 string.");
  }
  return { bytes, format: r.format ?? "bin", width: r.width, height: r.height, meta: r.meta };
}

/** Executes media jobs inside `worker_threads`, bounded by a `WorkerPool`. */
export class WorkerJobBackend implements JobBackend {
  public readonly name = "worker";
  private readonly pool: WorkerPool;

  constructor(options: WorkerJobBackendOptions) {
    this.pool = new WorkerPool({
      size: options.workers ?? 1,
      workerScript: options.workerScript,
      workerCode: options.workerCode,
      maxQueue: options.maxQueue,
      taskTimeoutMs: options.taskTimeoutMs,
      idleTimeoutMs: options.idleTimeoutMs,
      onWorkerError: options.onWorkerError,
    });
  }

  get maxConcurrency(): number {
    return this.pool.stats.size;
  }

  get poolStats() {
    return this.pool.stats;
  }

  async run(job: MediaJob): Promise<MediaOutput> {
    const request = {
      __novaMedia: "job",
      kind: job.kind,
      input: job.input,
      params: job.params ?? {},
    };
    const transferList =
      job.transferInput && job.input.byteLength === job.input.buffer.byteLength
        ? ([job.input.buffer] as Transferable[])
        : undefined;
    const result = await this.pool.run<WorkerMediaResult>(request, {
      token: job.token,
      onProgress: job.onProgress,
      transferList,
    });
    return normalizeWorkerOutput(result);
  }

  close(): Promise<void> {
    return this.pool.destroy();
  }
}

// ---------------------------------------------------------------------------
// Reference worker: a codec-free raw-RGBA downscale (real, dependency-free).
// ---------------------------------------------------------------------------

/**
 * Inline worker source implementing `kind: "image.downscale"` on raw RGBA bytes:
 * params `{ width, height, factor }` → box-averaged RGBA at `factor`× reduction.
 * Codec-free so it needs no native dependency; production pipelines use a
 * `sharp`/FFmpeg worker instead.
 */
export const RAW_IMAGE_WORKER_CODE = `
const { parentPort } = require("node:worker_threads");

function downscaleRgba(rgba, srcW, srcH, factor) {
  const dstW = Math.max(1, Math.floor(srcW / factor));
  const dstH = Math.max(1, Math.floor(srcH / factor));
  const out = new Uint8Array(dstW * dstH * 4);
  for (let y = 0; y < dstH; y++) {
    for (let x = 0; x < dstW; x++) {
      let r = 0, g = 0, b = 0, a = 0, n = 0;
      for (let dy = 0; dy < factor; dy++) {
        const sy = y * factor + dy;
        if (sy >= srcH) break;
        for (let dx = 0; dx < factor; dx++) {
          const sx = x * factor + dx;
          if (sx >= srcW) break;
          const i = (sy * srcW + sx) * 4;
          r += rgba[i]; g += rgba[i + 1]; b += rgba[i + 2]; a += rgba[i + 3]; n++;
        }
      }
      const o = (y * dstW + x) * 4;
      out[o] = Math.round(r / n);
      out[o + 1] = Math.round(g / n);
      out[o + 2] = Math.round(b / n);
      out[o + 3] = Math.round(a / n);
    }
  }
  return { out, dstW, dstH };
}

parentPort.on("message", (msg) => {
  const { __novaJobId, request } = msg;
  const kind = request.kind;
  const input = request.input;
  const params = request.params || {};
  try {
    if (kind === "image.downscale") {
      const rgba = input instanceof Uint8Array ? input : new Uint8Array(input);
      const width = params.width;
      const height = params.height;
      const factor = params.factor || 2;
      parentPort.postMessage({ __novaType: "progress", __novaJobId, progress: 0.5, message: "downscaling" });
      const { out, dstW, dstH } = downscaleRgba(rgba, width, height, factor);
      parentPort.postMessage({
        __novaType: "result",
        __novaJobId,
        ok: true,
        result: { output: out, format: "rgba", width: dstW, height: dstH },
      });
      return;
    }
    parentPort.postMessage({ __novaType: "result", __novaJobId, ok: false, error: "Unsupported media kind: " + kind });
  } catch (error) {
    parentPort.postMessage({ __novaType: "result", __novaJobId, ok: false, error: String((error && error.message) || error) });
  }
});
`;

export interface FfmpegEngineOptions {
  /** FFmpeg executable. Defaults to `"ffmpeg"` (resolved from `PATH`). */
  ffmpegPath?: string;
  /** Per-process timeout in ms; `0` disables. */
  timeoutMs?: number;
  /** Max concurrent FFmpeg processes. Defaults to 1. */
  maxProcesses?: number;
  cacheCapacity?: number;
  cacheBytes?: number;
  maxConcurrentJobs?: number;
  maxInFlightBytes?: number;
}

/**
 * Convenience: an engine whose backend runs jobs through FFmpeg (video poster /
 * transcode). Fails at run time with a clear error if `ffmpeg` is not installed.
 */
export function createFfmpegEngine(options: FfmpegEngineOptions = {}): MediaEngine {
  return new MediaEngine({
    backend: new ProcessJobBackend({
      planner: createFfmpegPlanner({ ffmpegPath: options.ffmpegPath }),
      maxProcesses: options.maxProcesses,
      timeoutMs: options.timeoutMs,
    }),
    cacheCapacity: options.cacheCapacity,
    cacheBytes: options.cacheBytes,
    maxConcurrentJobs: options.maxConcurrentJobs,
    maxInFlightBytes: options.maxInFlightBytes,
  });
}

/**
 * The engine Nova actually uses: **one** engine for every media job.
 *
 * The image jobs run in a worker thread and the video jobs in a child
 * process, but they share one governor - one concurrency and memory budget -
 * and one content-hash cache, so Nova never runs N encodes *and* M workers at
 * once (the media design's "one governor" rule).
 *
 * Both backends are created lazily, so a missing native codec only affects
 * the image jobs: the video path keeps working.
 */
export function createMediaEngine(options: {
  /** FFmpeg executable. Defaults to `"ffmpeg"` (resolved from `PATH`). */
  ffmpegPath?: string;
  /** Per-process timeout in ms; `0` disables. */
  timeoutMs?: number;
  /** Max concurrent FFmpeg processes. Defaults to 1. */
  maxProcesses?: number;
  /** Worker threads for the image backend. Defaults to 1. */
  workers?: number;
  cacheCapacity?: number;
  cacheBytes?: number;
  maxConcurrentJobs?: number;
  maxInFlightBytes?: number;
} = {}): MediaEngine {
  const backend = new RoutedBackend([
    {
      match: (kind) => kind.startsWith("image."),
      create: () => createImageBackend({ workers: options.workers ?? 1 }),
    },
    {
      match: (kind) => kind.startsWith("video.") || kind.startsWith("audio."),
      create: () =>
        new ProcessJobBackend({
          planner: createFfmpegPlanner({ ffmpegPath: options.ffmpegPath }),
          maxProcesses: options.maxProcesses,
          timeoutMs: options.timeoutMs,
        }),
    },
  ]);

  return new MediaEngine({
    backend,
    cacheCapacity: options.cacheCapacity,
    cacheBytes: options.cacheBytes,
    maxConcurrentJobs: options.maxConcurrentJobs,
    maxInFlightBytes: options.maxInFlightBytes,
  });
}

/** Convenience: a single-worker engine wired to the codec-free raw image worker. */
export function createRawImageEngine(options: {
  workers?: number;
  cacheCapacity?: number;
  cacheBytes?: number;
  maxConcurrentJobs?: number;
  maxInFlightBytes?: number;
} = {}): MediaEngine {
  return new MediaEngine({
    backend: new WorkerJobBackend({ workerCode: RAW_IMAGE_WORKER_CODE, workers: options.workers ?? 1 }),
    cacheCapacity: options.cacheCapacity,
    cacheBytes: options.cacheBytes,
    maxConcurrentJobs: options.maxConcurrentJobs,
    maxInFlightBytes: options.maxInFlightBytes,
  });
}

/**
 * The native modules the image pipeline needs. They are resolved (not
 * loaded) so a missing codec is reported as a clear, actionable error instead
 * of a raw "Cannot find module 'sharp'" from inside the worker.
 */
const IMAGE_CODEC_MODULES = ["sharp", "svgo", "@neplex/vectorizer"] as const;

/** Thrown when the optional image codecs are not installed. */
export class MediaCodecsUnavailableError extends Error {
  public readonly missing: string[];

  public constructor(missing: string[]) {
    super(
      `Image codecs are not installed (missing: ${missing.join(", ")}). ` +
        `Install them with: pnpm add -w sharp svgo @neplex/vectorizer`
    );
    this.name = "MediaCodecsUnavailableError";
    this.missing = missing;
  }
}

/** The image codec modules that cannot be resolved, if any. */
export function findMissingImageCodecs(): string[] {
  const missing: string[] = [];
  for (const name of IMAGE_CODEC_MODULES) {
    try {
      require.resolve(name);
    } catch {
      missing.push(name);
    }
  }
  return missing;
}

/**
 * The image backend (a worker thread running the sharp/SVGO/vectorizer
 * worker). Throws {@link MediaCodecsUnavailableError} when the native codecs
 * are not installed.
 */
export function createImageBackend(options: { workers?: number; workerScript?: string } = {}): JobBackend {
  const missing = findMissingImageCodecs();
  if (missing.length > 0) {
    throw new MediaCodecsUnavailableError(missing);
  }
  const script = options.workerScript ?? getImageWorkerScriptPath();
  if (!script || !fs.existsSync(script)) {
    throw new MediaCodecsUnavailableError(["worker-code/image-worker.js"]);
  }
  return new WorkerJobBackend({ workerScript: script, workers: options.workers ?? 1 });
}

/**
 * Convenience: an engine for sharp/SVGO/vectorizer image processing (GAP-MED-01).
 * Runs inside a `worker_threads` worker started from the real
 * `worker-code/image-worker.js` file, so `require("sharp")` resolves against
 * this package's dependencies rather than the process working directory.
 *
 * Supports job kinds:
 * - `"image.ladder"` — generates a responsive image ladder (AVIF, WebP, JPEG at multiple widths)
 * - `"image.lqip"` — builds the blur-up placeholder of a single image (tiny JPEG + dominant colour)
 * - `"image.optimize"` — optimizes a single image to a target format
 * - `"image.trace"` — traces a raster image to SVG using the vectorizer
 * - `"image.optimize-svg"` — optimizes SVG with SVGO
 */
export function createImageEngine(options: {
  workers?: number;
  cacheCapacity?: number;
  cacheBytes?: number;
  maxConcurrentJobs?: number;
  maxInFlightBytes?: number;
  /** Override the worker script (tests). */
  workerScript?: string;
} = {}): MediaEngine {
  return new MediaEngine({
    backend: createImageBackend({ workers: options.workers, workerScript: options.workerScript }),
    cacheCapacity: options.cacheCapacity,
    cacheBytes: options.cacheBytes,
    maxConcurrentJobs: options.maxConcurrentJobs,
    maxInFlightBytes: options.maxInFlightBytes,
  });
}
