import { describe, it, expect, afterEach } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { createRequire } from "node:module";
import { mediaCutoutProject } from "@nova/cli";
import {
  chromaCutoutMask,
  chromaDistance,
  dominantBorderColor,
  BUILTIN_CHROMA_ADAPTER,
  listBackgroundRemovalAdapters,
} from "@nova/media";

// The image runtime of the media engine, resolved from its own node_modules.
const sharp = createRequire(path.join(process.cwd(), "packages", "media", "src", "index.ts"))("sharp");

let dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
  dirs = [];
});

/** An 8x8 RGBA image: a white background with a 4x4 blue subject in the middle. */
function whiteSquareRaw(): { data: Buffer; width: number; height: number } {
  const width = 8;
  const height = 8;
  const data = Buffer.alloc(width * height * 4);
  for (let row = 0; row < height; row++) {
    for (let col = 0; col < width; col++) {
      const i = (row * width + col) * 4;
      const subject = row >= 2 && row <= 5 && col >= 2 && col <= 5;
      data[i] = subject ? 0 : 255;
      data[i + 1] = subject ? 60 : 255;
      data[i + 2] = subject ? 255 : 255;
      data[i + 3] = 255;
    }
  }
  return { data, width, height };
}

describe("MED-03: the built-in chroma cutout (no Python, no installs)", () => {
  it("finds the dominant border color", () => {
    const { data, width, height } = whiteSquareRaw();
    const background = dominantBorderColor(new Uint8Array(data), width, height);
    expect(background).toEqual({ r: 255, g: 255, b: 255 });
  });

  it("clears the background pixels and only them", () => {
    const { data, width, height } = whiteSquareRaw();
    const pixels = new Uint8Array(data);
    const cleared = chromaCutoutMask(pixels, width, height, { r: 255, g: 255, b: 255 }, 32);
    // The border ring (60 pixels) goes away; the 4x4 subject stays.
    expect(cleared).toBe(width * height - 16);
    expect(chromaDistance(0, 60, 255, { r: 255, g: 255, b: 255 })).toBe(450);
    for (let row = 0; row < height; row++) {
      for (let col = 0; col < width; col++) {
        const i = (row * width + col) * 4;
        const subject = row >= 2 && row <= 5 && col >= 2 && col <= 5;
        expect(pixels[i + 3]).toBe(subject ? 255 : 0);
      }
    }
  });

  it("produces a true RGBA PNG through the adapter", async () => {
    const { data, width, height } = whiteSquareRaw();
    const png = await sharp(data, { raw: { width, height, channels: 4 } }).png().toBuffer();
    const result = await BUILTIN_CHROMA_ADAPTER.removeBackground(new Uint8Array(png));
    expect(result.model).toContain("builtin-chroma");
    const out = sharp(Buffer.from(result.bytes));
    const meta = await out.metadata();
    expect(meta.format).toBe("png");
    expect(meta.width).toBe(width);
    expect(meta.height).toBe(height);
    const raw = await out.raw().toBuffer();
    // Pixel (0,0) is background: alpha 0.
    expect(raw[3]).toBe(0);
    // Pixel (4,4) is inside the subject: alpha 255, blue.
    expect(raw[(4 * width + 4) * 4 + 3]).toBe(255);
    expect(raw[(4 * width + 4) * 4 + 2]).toBe(255);
  });

  it("is registered in the process - no installs needed to list it", () => {
    expect(listBackgroundRemovalAdapters()).toContain("builtin-chroma");
  });

  it("runs end to end through `nova media cutout` (original kept)", async () => {
    const root = path.join(
      process.cwd(),
      `tmp-chroma-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
    );
    dirs.push(root);
    fs.mkdirSync(path.join(root, "src"), { recursive: true });
    fs.mkdirSync(path.join(root, "assets", "images"), { recursive: true });
    fs.writeFileSync(
      path.join(root, "nova.project.json"),
      JSON.stringify({ name: "Chroma", version: "0.1.0", schemaVersion: 1, entry: "src/index.nv" })
    );
    fs.writeFileSync(
      path.join(root, "src", "index.nv"),
      'component App { render { view { text(content: "hello") } } }'
    );

    // A real product-shot-shaped image: 64x48 red bg, green circle-ish subject.
    const width = 64;
    const height = 48;
    const raw = Buffer.alloc(width * height * 4);
    for (let row = 0; row < height; row++) {
      for (let col = 0; col < width; col++) {
        const i = (row * width + col) * 4;
        const subject = (col - 32) * (col - 32) + (row - 24) * (row - 24) <= 81;
        raw[i] = subject ? 34 : 230;
        raw[i + 1] = subject ? 197 : 242;
        raw[i + 2] = subject ? 94 : 246;
        raw[i + 3] = 255;
      }
    }
    const png = await sharp(raw, { raw: { width, height, channels: 4 } }).png().toBuffer();
    fs.writeFileSync(path.join(root, "assets", "images", "hero.png"), png);

    const result = await mediaCutoutProject(root, { source: "assets/images/hero.png", adapter: "builtin-chroma" });
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain("Nova cutout");
    expect(result.output).toContain("builtin-chroma");

    const cutouts = fs.readdirSync(path.join(root, "assets", "cutouts"));
    expect(cutouts.length).toBe(1);
    const cutoutRaw = await sharp(path.join(root, "assets", "cutouts", cutouts[0])).raw().toBuffer();
    // The four corners (background) are cleared.
    for (const [row, col] of [
      [0, 0],
      [0, width - 1],
      [height - 1, 0],
      [height - 1, width - 1],
    ]) {
      expect(cutoutRaw[(row * width + col) * 4 + 3]).toBe(0);
    }
    // The subject center keeps full alpha.
    expect(cutoutRaw[(24 * width + 32) * 4 + 3]).toBe(255);
    // The original is exactly what it was.
    expect(fs.readFileSync(path.join(root, "assets", "images", "hero.png")).equals(png)).toBe(true);
  });
});
