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
import { createFfmpegEngine, createImageEngine, MediaEngine } from "@nova/media";
import { importAsset, resolveAssetPath } from "@nova/assets";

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
export async function processMediaToAsset(options: ProcessMediaOptions): Promise<ProcessMediaResult> {
  const projectDir = path.resolve(options.projectDir);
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
