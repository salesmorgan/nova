// MED-03: the built-in background removal, in Nova itself.
//
// No Python, no external tools, no model files: `sharp` (already the media
// engine's image runtime) decodes the image, and a deterministic chroma
// flood-fill removes the background. The algorithm fits the job the Studio
// has: product shots, screenshots, logos - images whose background is one
// fairly even color. A busy photo needs a *segmentation model*: that is other
// runtimes through the adapter registry (e.g. rembg) - this adapter never
// pretends to be one.

import sharp from "sharp";
import { BackgroundRemovalAdapter, BackgroundRemovalResult } from "./cutout.js";

export interface ChromaCutoutOptions {
  /**
   * How far a pixel may sit from the background color and still count as the
   * background (per channel; an anti-aliased edge wants slack). Default 32.
   */
  tolerance?: number;
}

/**
 * The dominant border color: the background of a product shot / screenshot
 * touches all four edges, so the most common border color *is* the
 * background. Colors are quantized (>> 4) before they are voted on, so a
 * drawn gradient or JPEG noise cannot split the vote.
 */
export function dominantBorderColor(data: Uint8Array, width: number, height: number): { r: number; g: number; b: number } | undefined {
  const votes = new Map<number, { count: number; r: number; g: number; b: number }>();
  const sample = (row: number, col: number) => {
    const i = (row * width + col) * 4;
    const r = data[i];
    const g = data[i + 1];
    const b = data[i + 2];
    const key = ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4);
    const bucket = votes.get(key) ?? { count: 0, r: 0, g: 0, b: 0 };
    bucket.count++;
    bucket.r += r;
    bucket.g += g;
    bucket.b += b;
    votes.set(key, bucket);
  };
  for (let col = 0; col < width; col++) {
    sample(0, col);
    sample(height - 1, col);
  }
  for (let row = 1; row < height - 1; row++) {
    sample(row, 0);
    sample(row, width - 1);
  }
  let best: { count: number; r: number; g: number; b: number } | undefined;
  for (const bucket of votes.values()) {
    if (best === undefined || bucket.count > best.count) best = bucket;
  }
  if (best === undefined || best.count === 0) return undefined;
  return {
    r: Math.round(best.r / best.count),
    g: Math.round(best.g / best.count),
    b: Math.round(best.b / best.count),
  };
}

/** The Manhattan distance from the background color (per-channel sum). */
export function chromaDistance(r: number, g: number, b: number, background: { r: number; g: number; b: number }): number {
  const dr = Math.abs(r - background.r);
  const dg = Math.abs(g - background.g);
  const db = Math.abs(b - background.b);
  return dr + dg + db;
}

/**
 * The flood fill: from every border pixel that is background-colored, walk
 * inward through neighbors that are within the tolerance, and clear them.
 * The fill uses an explicit stack - a 4096 x 4096 image must not overflow the
 * call stack.
 */
export function chromaCutoutMask(
  data: Uint8Array,
  width: number,
  height: number,
  background: { r: number; g: number; b: number },
  tolerance: number
): number {
  const isBackground = (index: number): boolean => {
    const i = index * 4;
    return chromaDistance(data[i], data[i + 1], data[i + 2], background) <= tolerance * 3;
  };
  const visited = new Uint8Array(width * height);
  const stack: number[] = [];
  const push = (row: number, col: number) => {
    const index = row * width + col;
    if (visited[index]) return;
    if (!isBackground(index)) return;
    visited[index] = 1;
    stack.push(index);
  };
  for (let col = 0; col < width; col++) {
    push(0, col);
    push(height - 1, col);
  }
  for (let row = 1; row < height - 1; row++) {
    push(row, 0);
    push(row, width - 1);
  }
  let cleared = 0;
  while (stack.length > 0) {
    const index = stack.pop()!;
    const i = index * 4;
    data[i + 3] = 0; // the pixel leaves: alpha 0
    cleared++;
    const row = Math.floor(index / width);
    const col = index % width;
    if (row > 0) push(row - 1, col);
    if (row < height - 1) push(row + 1, col);
    if (col > 0) push(row, col - 1);
    if (col < width - 1) push(row, col + 1);
  }
  return cleared;
}

/**
 * The built-in adapter: decode → dominant border color → flood fill → PNG.
 */
export class ChromaBackgroundRemovalAdapter implements BackgroundRemovalAdapter {
  readonly id = "builtin-chroma";
  private readonly options: ChromaCutoutOptions;

  constructor(options: ChromaCutoutOptions = {}) {
    this.options = options;
  }

  /** The cutout. The input is never mutated. */
  async removeBackground(input: Uint8Array): Promise<BackgroundRemovalResult> {
    const image = sharp(Buffer.from(input), { failOn: "error" });
    const meta = await image.metadata();
    if (!meta.width || !meta.height) {
      throw new Error("The background removal needs an image with known dimensions.");
    }
    if (meta.width * meta.height > 16_000_000) {
      throw new Error(
        `The image is too large for the built-in background removal (${meta.width} x ${meta.height}). Downscale first: nova media image <file>.`
      );
    }
    const raw = await image
      .clone()
      .ensureAlpha()
      .raw()
      .toBuffer();
    const pixels = new Uint8Array(raw.buffer, raw.byteOffset, raw.length);
    const background = dominantBorderColor(pixels, meta.width, meta.height);
    let cleared = 0;
    if (background !== undefined) {
      cleared = chromaCutoutMask(
        pixels,
        meta.width,
        meta.height,
        background,
        this.options.tolerance ?? 32
      );
    }
    const bytes = await sharp(Buffer.from(pixels.buffer, pixels.byteOffset, pixels.length), {
      raw: { width: meta.width, height: meta.height, channels: 4 },
    })
      .png({ compressionLevel: 9 })
      .toBuffer();
    return {
      bytes: new Uint8Array(bytes),
      model: cleared > 0 ? "builtin-chroma" : "builtin-chroma (no background found - alpha kept)",
    };
  }
}

/** The built-in adapter instance (id "builtin-chroma"), for registration. */
export const BUILTIN_CHROMA_ADAPTER = new ChromaBackgroundRemovalAdapter();
