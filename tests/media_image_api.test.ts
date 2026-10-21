import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { deflateSync } from "node:zlib";
import * as fs from "node:fs";
import * as path from "node:path";
import { DevServer } from "@nova/web-engine";

/**
 * A real PNG, built without an image library: the tests must not depend on a
 * native encoder to exercise the image pipeline.
 */
function crc32(buf: Buffer): number {
  const table: number[] = [];
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) crc = table[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([length, body, crc]);
}

/** A `width` x `height` truecolor PNG. */
function makePng(width: number, height: number): Buffer {
  const raw = Buffer.alloc(height * (1 + width * 3));
  for (let y = 0; y < height; y++) {
    const row = y * (1 + width * 3);
    raw[row] = 0;
    for (let x = 0; x < width; x++) {
      const at = row + 1 + x * 3;
      raw[at] = 220;
      raw[at + 1] = 40;
      raw[at + 2] = 40;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

let dir = "";
let server: DevServer;
let PORT = 0;

function makeProject(): string {
  const root = path.join(
    process.cwd(),
    `tmp-media-image-api-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
  );
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.mkdirSync(path.join(root, "assets"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "nova.project.json"),
    JSON.stringify({ name: "Ladder", version: "0.1.0", schemaVersion: 1, entry: "src/index.nv" }, null, 2)
  );
  fs.writeFileSync(
    path.join(root, "src", "index.nv"),
    `component App {\n  render {\n    view(class: "root") {\n      image(src: "assets/hero.png", alt: "Hero")\n    }\n  }\n}\n`
  );
  fs.writeFileSync(path.join(root, "assets", "hero.png"), makePng(64, 48));
  return root;
}

function post(pathname: string, payload: unknown): Promise<Response> {
  return fetch(`http://127.0.0.1:${PORT}${pathname}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
}

beforeEach(async () => {
  dir = makeProject();
  server = new DevServer();
  PORT = await server.start(path.join(dir, "src", "index.nv"), 0);
});

afterEach(async () => {
  await server.stop();
  if (dir && fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("Studio API: /__nova_api/media/image-ladder", () => {
  it("builds a webp ladder and reports the srcset, the LQIP and the dominant colour", async () => {
    const res = await post("/__nova_api/media/image-ladder", {
      sourcePath: "assets/hero.png",
      format: "webp",
      widths: [32],
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.success).toBe(true);

    const ladder = body.ladder;
    expect(ladder.width).toBe(64);
    expect(ladder.height).toBe(48);
    expect(ladder.variants).toHaveLength(1);

    const variant = ladder.variants[0];
    expect(variant.format).toBe("webp");
    expect(variant.width).toBe(32);
    expect(variant.bytes).toBeGreaterThan(0);
    expect(variant.path).toMatch(/^assets\/images\/.*\.webp$/);
    expect(fs.existsSync(path.join(dir, variant.path))).toBe(true);

    expect(ladder.srcset.webp).toContain("32w");
    expect(ladder.pictureHtml).toContain("<picture");
    expect(ladder.lqip).toMatch(/^data:/);
    expect(ladder.dominantColor).toMatch(/^#[0-9a-f]{6}$/i);
  });

  it("converts to avif on request", async () => {
    const res = await post("/__nova_api/media/image-ladder", {
      sourcePath: "assets/hero.png",
      format: "avif",
      widths: [32],
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.success).toBe(true);
    expect(body.ladder.variants[0].format).toBe("avif");
    expect(body.ladder.variants[0].path).toMatch(/\.avif$/);
  });

  it("rejects a missing sourcePath", async () => {
    const res = await post("/__nova_api/media/image-ladder", {});
    expect(res.status).toBe(400);
    const body = (await res.json()) as any;
    expect(body.success).toBe(false);
    expect(body.error).toMatch(/sourcePath/);
  });

  it("reports a missing source file instead of throwing", async () => {
    const res = await post("/__nova_api/media/image-ladder", { sourcePath: "assets/nope.png" });
    expect(res.status).toBe(400);
    const body = (await res.json()) as any;
    expect(body.success).toBe(false);
    expect(typeof body.error).toBe("string");
  });

  it("crops the source before the ladder is built", async () => {
    const res = await post("/__nova_api/media/image-ladder", {
      sourcePath: "assets/hero.png",
      format: "webp",
      widths: [32],
      crop: { x: 8, y: 8, w: 32, h: 24 },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.success).toBe(true);
    // The source is 64x48; the crop is 32x24, so the variant keeps the ratio.
    expect(body.ladder.variants[0].width).toBe(32);
    expect(body.ladder.variants[0].height).toBe(24);
  });

  it("ignores a crop that is not a real box", async () => {
    const res = await post("/__nova_api/media/image-ladder", {
      sourcePath: "assets/hero.png",
      format: "webp",
      widths: [32],
      crop: { x: 0, y: 0, w: 0, h: 0 },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.success).toBe(true);
    // No crop: the whole 64x48 source, resized to 32 wide.
    expect(body.ladder.variants[0].width).toBe(32);
    expect(body.ladder.variants[0].height).toBe(24);
  });
});

describe("Studio API: /__nova_api/media/image-info", () => {
  it("reports the dimensions, the format and the file size", async () => {
    const res = await post("/__nova_api/media/image-info", { sourcePath: "assets/hero.png" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.success).toBe(true);
    expect(body.info.width).toBe(64);
    expect(body.info.height).toBe(48);
    expect(body.info.format).toBe("png");
    expect(body.info.hasAlpha).toBe(false);
    expect(body.info.bytes).toBeGreaterThan(0);
  });

  it("rejects a missing sourcePath", async () => {
    const res = await post("/__nova_api/media/image-info", {});
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/sourcePath/);
  });
});

describe("Studio UI: the image context menu", () => {
  it("ships the image entries and the ladder call in the Studio shell", async () => {
    const res = await fetch(`http://127.0.0.1:${PORT}/studio`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Optimize image...");
    expect(html).toContain("Convert to AVIF");
    expect(html).toContain("Image info");
    expect(html).toContain("/__nova_api/media/image-ladder");
    expect(html).toContain("/__nova_api/media/image-info");
    expect(html).toContain("optimizeImage");
    expect(html).toContain("openImageDialog");
    expect(html).toContain("showImageInfo");
  });

  it("keeps the video entries next to the image ones", async () => {
    const res = await fetch(`http://127.0.0.1:${PORT}/studio`);
    const html = await res.text();
    expect(html).toContain("Extract frame as image");
    expect(html).toContain("Trim / Crop / Convert...");
  });
});
