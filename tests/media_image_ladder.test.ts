import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createImageEngine, MediaEngine } from "@nova/media";

/**
 * A real, decodable 64x64 PNG (generated with sharp, embedded so the test
 * needs no native dependency of its own). The previous hand-written byte
 * sequence had invalid CRCs and could not be decoded.
 */
const PNG_64x64_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAjklEQVR4nO3PAQkAAADCMOO8fx7DGEMEYQF+GaapXuAPME31An+AaaoX+ANMU73AH2Ca6gX+ANNUL/AHmKZ6gT/ANNUL/AGmqV7gDzBN9QJ/gGmqF/gDTFO9wB9gmuoF/gDTVC/wB5imeoE/wDTVC/wBpqle4A8wTfUCf4Bpqhf4A0xTvcAfYJrqBf4A0wLzk8EPy5cjEQAAAABJRU5ErkJggg==";

function makePng(): Uint8Array {
  return new Uint8Array(Buffer.from(PNG_64x64_BASE64, "base64"));
}

describe("Image Engine (GAP-MED-01)", () => {
  let engine: MediaEngine;

  beforeEach(() => {
    engine = createImageEngine({ workers: 1 });
  });

  afterEach(async () => {
    await engine.close();
  });

  it("should create an image engine", () => {
    expect(engine).toBeDefined();
    expect(engine.stats.backend).toBe("worker");
  });

  it("should run image.ladder job and return ladder + srcset + pictureHtml", async () => {
    const png = makePng();
    const result = await engine.run({
      kind: "image.ladder",
      input: png,
      params: {
        widths: [32, 64],
        formats: ["webp", "jpeg"],
        quality: 75,
      },
    });

    expect(result.format).toBe("json");
    expect(result.bytes).toBeDefined();
    const data = JSON.parse(new TextDecoder().decode(result.bytes));
    expect(data.ladder).toBeDefined();
    expect(data.ladder["32"]).toBeDefined();
    expect(data.ladder["32"].webp).toMatch(/^data:image\/webp;base64,/);
    expect(data.ladder["32"].jpeg).toMatch(/^data:image\/jpeg;base64,/);
    expect(data.ladder["64"]).toBeDefined();
    expect(data.srcset).toBeDefined();
    expect(data.srcset.webp).toContain("32w");
    expect(data.srcset.webp).toContain("64w");
    expect(data.pictureHtml).toContain("<picture>");
    expect(data.pictureHtml).toContain('source type="image/webp"');
    expect(data.pictureHtml).toContain("<img src=");
    expect(data.originalWidth).toBe(64);
    expect(data.originalHeight).toBe(64);
  });

  it("should run image.optimize job and return optimized image", async () => {
    const png = makePng();
    const result = await engine.run({
      kind: "image.optimize",
      input: png,
      params: {
        format: "webp",
        quality: 80,
        width: 32,
      },
    });

    expect(result.format).toBe("webp");
    expect(result.bytes.byteLength).toBeGreaterThan(0);
    // the optimized bytes must be a real WebP (RIFF....WEBP)
    const header = Buffer.from(result.bytes).subarray(0, 4).toString("ascii");
    expect(header).toBe("RIFF");
    expect(Buffer.from(result.bytes).subarray(8, 12).toString("ascii")).toBe("WEBP");
  });

  it("should run image.trace job and return SVG", async () => {
    const png = makePng();
    const result = await engine.run({
      kind: "image.trace",
      input: png,
      params: {
        colorPrecision: 4,
        mode: "polygon",
      },
    });

    expect(result.format).toBe("svg");
    expect(result.bytes.byteLength).toBeGreaterThan(0);
    const svg = new TextDecoder().decode(result.bytes);
    expect(svg).toContain("<svg");
    expect(svg).toContain("</svg>");
  });

  it("should run image.optimize-svg job and return optimized SVG", async () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><rect x="10" y="10" width="80" height="80" fill="red"/></svg>`;
    const input = new TextEncoder().encode(svg);
    const result = await engine.run({
      kind: "image.optimize-svg",
      input,
    });

    expect(result.format).toBe("svg");
    expect(result.bytes.byteLength).toBeGreaterThan(0);
    const optimized = new TextDecoder().decode(result.bytes);
    expect(optimized).toContain("<svg");
    expect(optimized).not.toContain("width="); // removeDimensions plugin
    expect(optimized).not.toContain("height="); // removeDimensions plugin
  });

  it("should cache identical jobs", async () => {
    const png = makePng();
    const job = {
      kind: "image.optimize",
      input: png,
      params: { format: "webp", quality: 80 },
    };

    const first = await engine.run(job);
    const second = await engine.run({ ...job, input: new Uint8Array(png) });

    expect(engine.stats.cacheHits).toBe(1);
    expect(second).toEqual(first);
  });
});
