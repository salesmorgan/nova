/**
 * Media pipeline — the bridge from an interactive action (Studio right-click
 * menu, CLI, or SDK call) to a persisted project asset.
 *
 * `extractFrameToAsset` is the first vertical slice: it pulls one frame out of a
 * video with the {@link MediaEngine} (FFmpeg process backend), stores the result
 * under the project's assets directory via the asset manager, and returns a
 * descriptor the caller can turn into a `.nv` reference.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import {
  createFfmpegEngine,
  createImageEngine,
  DEFAULT_VIDEO_RENDITIONS,
  MediaEngine,
  probeMedia,
  renditionBitrateKbps,
  renditionsForWidth,
  requireBackgroundRemovalAdapter,
} from "@nova/media";
import type { AdaptiveStreamFormat, VideoRendition } from "@nova/media";
import { importAsset, importAssetSet, resolveAssetPath } from "@nova/assets";

export interface ExtractFrameOptions {
  /** Project root (absolute or relative to cwd). */
  projectDir: string;
  /** Source video, project-relative POSIX path, e.g. `assets/video/hero.mp4`. */
  sourcePath: string;
  /** Seconds into the video to capture. */
  timeSec: number;
  /** Output image format. Defaults to `"jpg"`. */
  format?: "jpg" | "png";
  /** Assets directory, relative to the project root. Defaults to `assets`. */
  assetsDir?: string;
  /** Subdirectory under the assets directory. Defaults to `media`. */
  subdir?: string;
  /** Reuse an existing engine (e.g. a shared cached one). */
  engine?: MediaEngine;
}

export interface ExtractFrameResult {
  /** Project-relative POSIX path of the stored image. */
  path: string;
  absolutePath: string;
  /** Content hash of the stored image. */
  hash: string;
  /** False when the identical frame was already stored. */
  created: boolean;
  sourcePath: string;
  timeSec: number;
  format: string;
  bytes: number;
  /**
   * Best-effort flag: true when the frame was served from the engine's cache.
   * When a shared `engine` runs concurrent jobs this can be inaccurate, since it
   * is inferred from a global cache-hit counter. Never affects stored bytes.
   */
  cached: boolean;
}

export interface ProcessMediaOptions {
  projectDir: string;
  /** Source media, project-relative POSIX path. */
  sourcePath: string;
  /** Media job kind, e.g. `"video.transcode"`. */
  kind: string;
  params?: Record<string, unknown>;
  /** Output file name; its extension should match the produced format. */
  fileName: string;
  assetsDir?: string;
  subdir?: string;
  engine?: MediaEngine;
}

export interface ProcessMediaResult {
  path: string;
  absolutePath: string;
  hash: string;
  created: boolean;
  format: string;
  bytes: number;
  cached: boolean;
}

export interface ImagePlaceholderOptions {
  projectDir: string;
  /** Source image, project-relative POSIX path. */
  sourcePath: string;
  /** Reuse an existing image engine. */
  engine?: MediaEngine;
}

export interface ImagePlaceholderResult {
  /** A tiny blurred JPEG as a data URI, or `null` when it could not be built. */
  lqip: string | null;
  /** The dominant colour as `#rrggbb`, or `null`. */
  dominantColor: string | null;
  /** Intrinsic width in pixels (0 when unknown). */
  width: number;
  /** Intrinsic height in pixels (0 when unknown). */
  height: number;
}

/**
 * Build the blur-up placeholder of a single project image.
 *
 * Unlike {@link generateImageLadder} this writes nothing: it only returns the
 * tiny placeholder, the dominant colour and the intrinsic size. That makes it
 * cheap enough to run for every image of a live preview.
 */
export async function generateImagePlaceholder(
  options: ImagePlaceholderOptions
): Promise<ImagePlaceholderResult> {
  const projectDir = path.resolve(options.projectDir);
  const sourceAbs = resolveAssetPath(projectDir, options.sourcePath);
  if (!fs.existsSync(sourceAbs)) {
    throw new Error(`Source image not found: ${options.sourcePath}`);
  }

  const input = new Uint8Array(fs.readFileSync(sourceAbs));
  const ownEngine = options.engine === undefined;
  const engine = options.engine ?? createImageEngine();

  try {
    const output = await engine.run({
      kind: "image.lqip",
      input,
      params: {},
    });

    const payload = JSON.parse(new TextDecoder().decode(output.bytes)) as {
      lqip?: string | null;
      dominantColor?: string | null;
      width?: number;
      height?: number;
    };

    return {
      lqip: payload.lqip ?? null,
      dominantColor: payload.dominantColor ?? null,
      width: payload.width ?? 0,
      height: payload.height ?? 0,
    };
  } finally {
    if (ownEngine) await engine.close();
  }
}

export interface ImageLadderOptions {
  projectDir: string;
  /** Source image, project-relative POSIX path. */
  sourcePath: string;
  /** Base name for the generated files (without extension). */
  name?: string;
  /** Target widths in CSS pixels. */
  widths?: number[];
  /** Output formats. Defaults to AVIF + WebP + JPEG. */
  formats?: Array<"avif" | "webp" | "jpeg" | "png">;
  /** Encoder quality (0..100). */
  quality?: number;
  /** Crop the source before the ladder is built: { x, y, w, h } in pixels. */
  crop?: { x: number; y: number; w: number; h: number };
  /** Also emit 2x variants. */
  retina?: boolean;
  /** Subdirectory under `assets/`. Defaults to `images`. */
  subdir?: string;
  /**
   * Write the variants under this directory instead of the project's assets
   * directory (used by `nova export`, which emits into `dist/`). The returned
   * paths are then relative to that directory.
   */
  outputDir?: string;
  /** Reuse an existing image engine. */
  engine?: MediaEngine;
}

export interface ImageLadderVariant {
  format: string;
  width: number;
  height: number;
  /** Project-relative POSIX path of the stored file. */
  path: string;
  bytes: number;
}

export interface ImageLadderResult {
  sourcePath: string;
  /** Project-relative POSIX paths of every generated variant. */
  variants: ImageLadderVariant[];
  /** `srcset` per format (project-relative URLs). */
  srcset: Record<string, string>;
  /** A ready-to-paste `<picture>` element. */
  pictureHtml: string;
  /** Intrinsic size of the source image. */
  width: number;
  height: number;
  /** Tiny blurred placeholder (data URI) for blur-up loading. */
  lqip: string | null;
  /** Dominant colour (`#rrggbb`) for placeholder backgrounds. */
  dominantColor: string | null;
}

/**
 * Generate a responsive image ladder for a project image and store the
 * variants under `assets/` with **hash-addressed names** (`<name>-<hash8>.<ext>`),
 * so identical bytes are stored once and the URLs are stable across rebuilds.
 *
 * Returns the variant paths, per-format `srcset` strings, a `<picture>`
 * element, the intrinsic size, an LQIP placeholder and the dominant colour.
 */
export interface ImageInfoOptions {
  projectDir: string;
  /** Source image, project-relative POSIX path. */
  sourcePath: string;
  /** Reuse an existing image engine. */
  engine?: MediaEngine;
}

export interface ImageInfoResult {
  width: number;
  height: number;
  format: string;
  hasAlpha: boolean;
  bytes: number;
}

/**
 * The image's own facts - the dimensions, the format, the alpha channel and
 * the file size. Nothing is re-encoded, so it is cheap.
 */
export async function readImageInfo(options: ImageInfoOptions): Promise<ImageInfoResult> {
  const projectDir = path.resolve(options.projectDir);
  const sourceAbs = resolveAssetPath(projectDir, options.sourcePath);
  if (!fs.existsSync(sourceAbs)) {
    throw new Error(`Source image not found: ${options.sourcePath}`);
  }
  const input = new Uint8Array(fs.readFileSync(sourceAbs));
  const ownEngine = options.engine === undefined;
  const engine = options.engine ?? createImageEngine();
  try {
    const output = await engine.run({ kind: "image.info", input, params: {} });
    const payload = JSON.parse(new TextDecoder().decode(output.bytes)) as {
      width?: number;
      height?: number;
      format?: string;
      hasAlpha?: boolean;
    };
    return {
      width: Number(payload.width) || 0,
      height: Number(payload.height) || 0,
      format: String(payload.format || ""),
      hasAlpha: payload.hasAlpha === true,
      bytes: input.byteLength,
    };
  } finally {
    if (ownEngine) await engine.close();
  }
}

export async function generateImageLadder(
  options: ImageLadderOptions
): Promise<ImageLadderResult> {
  const projectDir = path.resolve(options.projectDir);
  const sourceAbs = resolveAssetPath(projectDir, options.sourcePath);
  if (!fs.existsSync(sourceAbs)) {
    throw new Error(`Source image not found: ${options.sourcePath}`);
  }

  const input = new Uint8Array(fs.readFileSync(sourceAbs));
  const ownEngine = options.engine === undefined;
  const engine = options.engine ?? createImageEngine();
  const baseName =
    options.name ?? path.basename(sourceAbs, path.extname(sourceAbs)).replace(/[^A-Za-z0-9_-]/g, "-");

  try {
    const output = await engine.run({
      kind: "image.ladder",
      input,
      params: {
        widths: options.widths,
        formats: options.formats,
        quality: options.quality,
        retina: options.retina === true,
        crop: options.crop,
      },
    });

    const payload = JSON.parse(new TextDecoder().decode(output.bytes)) as {
      ladder: Record<string, Record<string, string>>;
      srcset: Record<string, string>;
      pictureHtml: string;
      originalWidth?: number;
      originalHeight?: number;
      lqip?: string | null;
      dominantColor?: string | null;
    };

    const variants: ImageLadderVariant[] = [];
    const srcset: Record<string, string> = {};
    const subdir = options.subdir ?? "images";
    // When an output directory is given (export), the variants are written
    // there and the returned paths are relative to it.
    const writeRoot = options.outputDir ?? projectDir;
    // `importAsset` places files under `<root>/<assetsDir>/<subdir>`, so the
    // subdir is relative to the assets directory in both cases.
    const writeSubdir = subdir;

    for (const format of Object.keys(payload.srcset)) {
      const entries: string[] = [];
      // Two requested widths can clamp to the same actual width (a small
      // source is never enlarged); every width is listed and stored once.
      const seenWidths = new Set<number>();
      for (const [widthKey, bucket] of Object.entries(payload.ladder)) {
        const dataUri = bucket[format];
        if (typeof dataUri !== "string") continue;
        const width = Number(bucket[`${format}@w`] ?? widthKey);
        if (seenWidths.has(width)) continue;
        seenWidths.add(width);
        const height = Number(bucket[`${format}@h`] ?? 0);
        const bytes = new Uint8Array(Buffer.from(dataUri.slice(dataUri.indexOf(",") + 1), "base64"));
        // Hash-addressed name: stable across rebuilds, unique per content.
        const stored = importAsset(writeRoot, `${baseName}-${width}w.${format}`, bytes, {
          subdir: writeSubdir,
        });
        variants.push({
          format,
          width,
          height,
          path: stored.path,
          bytes: bytes.byteLength,
        });
        entries.push(`${stored.path} ${width}w`);
      }
      if (entries.length > 0) srcset[format] = entries.join(", ");
    }

    // Rebuild the <picture> markup with the stored (relative) paths.
    let pictureHtml = "<picture>\n";
    for (const format of ["avif", "webp"]) {
      const value = srcset[format];
      if (!value) continue;
      pictureHtml += `  <source type="image/${format}" srcset="${value}">\n`;
    }
    const fallbackFormat = srcset.jpeg ? "jpeg" : srcset.png ? "png" : Object.keys(srcset)[0];
    const fallback = fallbackFormat ? srcset[fallbackFormat] : "";
    const fallbackSrc = fallback.split(",")[0]?.trim().split(" ")[0] ?? "";
    pictureHtml +=
      `  <img src="${fallbackSrc}" alt="" loading="lazy"` +
      (payload.originalWidth && payload.originalHeight
        ? ` width="${payload.originalWidth}" height="${payload.originalHeight}"`
        : "") +
      ">\n";
    pictureHtml += "</picture>";

    return {
      sourcePath: options.sourcePath,
      variants: variants.sort((a, b) => a.width - b.width || a.format.localeCompare(b.format)),
      srcset,
      pictureHtml,
      width: payload.originalWidth ?? 0,
      height: payload.originalHeight ?? 0,
      lqip: payload.lqip ?? null,
      dominantColor: payload.dominantColor ?? null,
    };
  } finally {
    if (ownEngine) await engine.close();
  }
}

/**
 * Run a generic media job (transcode/trim/crop/convert) on a project asset and
 * store the result back into the project's assets directory.
 */
export async function processMediaToAsset(options: ProcessMediaOptions): Promise<ProcessMediaResult> {  const projectDir = path.resolve(options.projectDir);
  const sourceAbs = resolveAssetPath(projectDir, options.sourcePath);
  if (!fs.existsSync(sourceAbs)) {
    throw new Error(`Source media not found: ${options.sourcePath}`);
  }

  const input = new Uint8Array(fs.readFileSync(sourceAbs));
  const ownEngine = options.engine === undefined;
  const engine = options.engine ?? createFfmpegEngine();
  try {
    const before = engine.stats.cacheHits;
    const output = await engine.run({ kind: options.kind, input, params: options.params });
    const cached = engine.stats.cacheHits > before;
    const stored = importAsset(projectDir, options.fileName, output.bytes, {
      assetsDir: options.assetsDir,
      subdir: options.subdir ?? "media",
    });
    return {
      path: stored.path,
      absolutePath: stored.absolutePath,
      hash: stored.hash,
      created: stored.created,
      format: output.format,
      bytes: output.bytes.byteLength,
      cached,
    };
  } finally {
    if (ownEngine) await engine.close();
  }
}

function frameFileName(sourcePath: string, timeSec: number, format: string): string {
  const stem = path
    .basename(sourcePath, path.extname(sourcePath))
    .replace(/[^\w.-]+/g, "-")
    .replace(/^-+|-+$/g, "") || "frame";
  const time = String(timeSec).replace(/[^\d.]/g, "").replace(/\./g, "_") || "0";
  return `${stem}-frame-${time}s.${format}`;
}

/**
 * Extract a single frame from `sourcePath` at `timeSec`, store it in the
 * project's assets directory, and return where it landed.
 */
export async function extractFrameToAsset(options: ExtractFrameOptions): Promise<ExtractFrameResult> {
  const projectDir = path.resolve(options.projectDir);
  const format = options.format ?? "jpg";
  const sourceAbs = resolveAssetPath(projectDir, options.sourcePath);
  if (!fs.existsSync(sourceAbs)) {
    throw new Error(`Source media not found: ${options.sourcePath}`);
  }

  const input = new Uint8Array(fs.readFileSync(sourceAbs));
  const ownEngine = options.engine === undefined;
  const engine = options.engine ?? createFfmpegEngine();
  try {
    const before = engine.stats.cacheHits;
    const output = await engine.run({
      kind: "video.poster",
      input,
      params: { at: options.timeSec, format },
    });
    const cached = engine.stats.cacheHits > before;
    const outputFormat = output.format || format;

    const stored = importAsset(
      projectDir,
      frameFileName(options.sourcePath, options.timeSec, outputFormat),
      output.bytes,
      { assetsDir: options.assetsDir, subdir: options.subdir ?? "media" }
    );

    return {
      path: stored.path,
      absolutePath: stored.absolutePath,
      hash: stored.hash,
      created: stored.created,
      sourcePath: options.sourcePath,
      timeSec: options.timeSec,
      format: outputFormat,
      bytes: output.bytes.byteLength,
      cached,
    };
  } finally {
    if (ownEngine) await engine.close();
  }
}

export interface VideoRenditionOptions {
  projectDir: string;
  /** The source video, project-relative POSIX path. */
  sourcePath: string;
  /** `"hls"` (default) or `"dash"`. */
  format?: AdaptiveStreamFormat;
  /** The renditions to encode. Defaults to the 1080p → 360p ladder. */
  renditions?: readonly VideoRendition[];
  /** The segment length in seconds. Defaults to 6. */
  segmentSeconds?: number;
  /** The directory name under `assets/video/`. Defaults to the source name. */
  name?: string;
  /** Subdirectory under `assets/`. Defaults to `video`. */
  subdir?: string;
  /** Assets directory, relative to the project root. Defaults to `assets`. */
  assetsDir?: string;
  /** Reuse an existing engine. */
  engine?: MediaEngine;
}

export interface VideoRenditionResult {
  sourcePath: string;
  /** Project-relative path of the directory holding the stream. */
  path: string;
  /** The format that was packaged. */
  format: AdaptiveStreamFormat;
  /** The renditions that were encoded. */
  renditions: Array<{ width: number; bitrateKbps: number }>;
  /** The manifest (the master playlist or the DASH manifest). */
  manifest: string;
  /** The project-relative path of the manifest. */
  manifestPath: string;
  /** The files that were stored, keyed by their path inside the directory. */
  files: Record<string, string>;
  /** A ready-to-paste `<video>` element. */
  videoHtml: string;
  /** The total number of bytes stored. */
  bytes: number;
}

/**
 * Package a video as an **adaptive stream** (HLS or DASH) and store it in the
 * project.
 *
 * One source becomes several renditions (1080p → 360p); the player picks the
 * one that fits the connection and can switch mid-playback. The playlists
 * refer to the init segments and the media segments by name, so the whole tree
 * is stored as one asset directory.
 */
export async function generateVideoRenditions(
  options: VideoRenditionOptions
): Promise<VideoRenditionResult> {
  const projectDir = path.resolve(options.projectDir);
  const format = options.format ?? "hls";
  const sourceAbs = resolveAssetPath(projectDir, options.sourcePath);
  if (!fs.existsSync(sourceAbs)) {
    throw new Error(`Source video not found: ${options.sourcePath}`);
  }

  const input = new Uint8Array(fs.readFileSync(sourceAbs));
  const ownEngine = options.engine === undefined;
  const engine = options.engine ?? createFfmpegEngine();

  try {
    // The source decides which renditions are possible (a rendition wider than
    // the source would only upscale it) and whether there is an audio track
    // (the variant map refers to the audio streams by index).
    const probe = await probeMedia(input);
    const requested = options.renditions ?? DEFAULT_VIDEO_RENDITIONS;
    const renditions = renditionsForWidth(requested, probe.width);
    if (renditions.length === 0) {
      throw new Error("No rendition fits the source video.");
    }

    const output = await engine.run({
      kind: "video.adaptive",
      input,
      params: {
        format,
        renditions: renditions.map((rendition) => ({
          width: rendition.width,
          bitrateKbps: renditionBitrateKbps(rendition),
        })),
        hasAudio: probe.hasAudio,
        segmentSeconds: options.segmentSeconds ?? 6,
        duration: probe.durationSec,
      },
    });

    const files = output.files ?? {};
    if (Object.keys(files).length === 0) {
      throw new Error("The adaptive stream produced no files.");
    }

    const manifestName = format === "dash" ? "manifest.mpd" : "master.m3u8";
    const manifestBytes = files[manifestName];
    if (!manifestBytes) {
      throw new Error(`The adaptive stream has no '${manifestName}'.`);
    }

    // The directory holds one stream: HLS and DASH of the same video are two
    // different streams and must not share a directory.
    const baseName =
      path.basename(sourceAbs, path.extname(sourceAbs)).replace(/[^A-Za-z0-9_-]/g, "-") || "video";
    const directoryName = options.name ?? `${baseName}-${format}`;

    const stored = importAssetSet(projectDir, directoryName, files, {
      assetsDir: options.assetsDir,
      subdir: options.subdir ?? "video",
    });

    const manifestPath = `${stored.path}/${stored.files[manifestName]}`;
    const encoded = (output.meta?.renditions ?? []) as Array<{
      width: number;
      bitrateKbps: number;
    }>;

    // The `<video>` element: the manifest first, the poster as the fallback
    // image. Safari plays HLS natively; every other browser uses DASH when it
    // is there and falls back to the progressive source.
    const mime = format === "dash" ? "application/dash+xml" : "application/vnd.apple.mpegurl";
    const videoHtml =
      `<video controls playsinline>` +
      `<source src="${manifestPath}" type="${mime}">` +
      `</video>`;

    return {
      sourcePath: options.sourcePath,
      path: stored.path,
      format,
      renditions: encoded,
      manifest: manifestName,
      manifestPath,
      files: stored.files,
      videoHtml,
      bytes: stored.bytes,
    };
  } finally {
    if (ownEngine) await engine.close();
  }
}

export interface VideoSpriteOptions {
  projectDir: string;
  /** The source video, project-relative POSIX path. */
  sourcePath: string;
  /** The width of one frame in the sheet. Defaults to 160. */
  frameWidth?: number;
  /** The height of one frame in the sheet. Defaults to 90. */
  frameHeight?: number;
  /** The number of columns. Defaults to 6. */
  columns?: number;
  /** The number of rows. Defaults to 5. */
  rows?: number;
  /** How many frames are sampled per second. Defaults to 1. */
  framesPerSecond?: number;
  /** The file name of the stored sheet. */
  name?: string;
  /** Subdirectory under `assets/`. Defaults to `video`. */
  subdir?: string;
  /** Assets directory, relative to the project root. Defaults to `assets`. */
  assetsDir?: string;
  /** Reuse an existing engine. */
  engine?: MediaEngine;
}

export interface VideoSpriteResult {
  sourcePath: string;
  /** Project-relative path of the stored sprite sheet. */
  path: string;
  /** The width of the whole sheet in pixels. */
  width: number;
  /** The height of the whole sheet in pixels. */
  height: number;
  /** The width of one frame in pixels. */
  frameWidth: number;
  /** The height of one frame in pixels. */
  frameHeight: number;
  /** The number of columns. */
  columns: number;
  /** The number of rows. */
  rows: number;
  /** A ready-to-paste CSS rule for a hover preview. */
  css: string;
}

/**
 * Build a **hover-preview sprite sheet** from a video: a grid of frames in one
 * image, so a hover can step through the video by moving the background
 * position instead of loading a second video.
 */
export async function generateVideoSprite(options: VideoSpriteOptions): Promise<VideoSpriteResult> {
  const projectDir = path.resolve(options.projectDir);
  const sourceAbs = resolveAssetPath(projectDir, options.sourcePath);
  if (!fs.existsSync(sourceAbs)) {
    throw new Error(`Source video not found: ${options.sourcePath}`);
  }

  const frameWidth = options.frameWidth ?? 160;
  const frameHeight = options.frameHeight ?? 90;
  const columns = options.columns ?? 6;
  const rows = options.rows ?? 5;
  const framesPerSecond = options.framesPerSecond ?? 1;

  const input = new Uint8Array(fs.readFileSync(sourceAbs));
  const ownEngine = options.engine === undefined;
  const engine = options.engine ?? createFfmpegEngine();
  try {
    const output = await engine.run({
      kind: "video.sprite",
      input,
      params: { frameWidth, frameHeight, columns, rows, fps: framesPerSecond },
    });

    const stem =
      path.basename(sourceAbs, path.extname(sourceAbs)).replace(/[^\w.-]+/g, "-") || "video";
    const fileName = options.name ?? `${stem}-sprite.png`;
    const stored = importAsset(projectDir, fileName, output.bytes, {
      assetsDir: options.assetsDir,
      subdir: options.subdir ?? "video",
    });

    // The hover preview: the sheet is the background, and the frame is chosen
    // by moving the background position.
    const css =
      `.nova-sprite { width: ${frameWidth}px; height: ${frameHeight}px; ` +
      `background-image: url(${stored.path}); background-size: ${frameWidth * columns}px ${frameHeight * rows}px; }`;

    return {
      sourcePath: options.sourcePath,
      path: stored.path,
      width: frameWidth * columns,
      height: frameHeight * rows,
      frameWidth,
      frameHeight,
      columns,
      rows,
      css,
    };
  } finally {
    if (ownEngine) await engine.close();
  }
}

export interface RemoveBackgroundOptions {
  projectDir: string;
  /** Source image, project-relative POSIX path. */
  sourcePath: string;
  /** The adapter id; "default" (the project's registered default) omitted. */
  adapterId?: string;
  /** Assets directory, relative to the project root. Defaults to `assets`. */
  assetsDir?: string;
  /** Subdirectory under the assets directory. Defaults to `cutouts`. */
}

export interface RemoveBackgroundResult {
  /** Project-relative POSIX path of the stored cutout (PNG, alpha kept). */
  path: string;
  absolutePath: string;
  /** Content hash of the stored cutout. */
  hash: string;
  created: boolean;
  /** The adapter (model) that produced the result. */
  model: string;
  /** The original image stays in place - the cutout never replaces it. */
  originalPath: string;
  bytes: number;
}

/**
 * MED-03 / F-51: remove the background of a stored image with a registered
 * model adapter and store the cutout hash-addressed. The original is never
 * touched - restoration is a no-op by construction, and the project has both
 * files.
 */
export async function removeBackgroundToAsset(
  options: RemoveBackgroundOptions
): Promise<RemoveBackgroundResult> {
  const projectDir = path.resolve(options.projectDir);
  const sourceAbs = resolveAssetPath(projectDir, options.sourcePath);
  if (!fs.existsSync(sourceAbs)) {
    throw new Error(`Source image not found: ${options.sourcePath}`);
  }
  const adapter = requireBackgroundRemovalAdapter(options.adapterId ?? "default");
  const input = new Uint8Array(fs.readFileSync(sourceAbs));
  const result = await adapter.removeBackground(input);
  const stem =
    path
      .basename(sourceAbs, path.extname(sourceAbs))
      .replace(/[^\w.-]+/g, "-")
      .replace(/^-+|-+$/g, "") || "image";
  const stored = importAsset(projectDir, `${stem}-cutout.png`, result.bytes, {
    assetsDir: options.assetsDir,
    subdir: "cutouts",
  });
  return {
    path: stored.path,
    absolutePath: stored.absolutePath,
    hash: stored.hash,
    created: stored.created,
    model: result.model || adapter.id,
    originalPath: options.sourcePath.replace(/^\/+/, ""),
    bytes: result.bytes.byteLength,
  };
}
