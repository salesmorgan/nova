import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { generateImageLadder } from "@nova/web-engine";
import { mediaProject } from "@nova/cli";

const PNG_64x64_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAjklEQVR4nO3PAQkAAADCMOO8fx7DGEMEYQF+GaapXuAPME31An+AaaoX+ANMU73AH2Ca6gX+ANNUL/AHmKZ6gT/ANNUL/AGmqV7gDzBN9QJ/gGmqF/gDTFO9wB9gmuoF/gDTVC/wB5imeoE/wDTVC/wBpqle4A8wTfUCf4Bpqhf4A0xTvcAfYJrqBf4A0wLzk8EPy5cjEQAAAABJRU5ErkJggg==";

function tmpProject(): string {
  const dir = path.join(
    process.cwd(),
    `tmp-ladder-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
  );
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.mkdirSync(path.join(dir, "assets", "images"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "nova.project.json"),
    JSON.stringify({ name: "Ladder", version: "0.1.0", schemaVersion: 1, entry: "src/index.nv" })
  );
  fs.writeFileSync(
    path.join(dir, "src", "index.nv"),
    'component App { render { view { text(content: "hi") } } }'
  );
  fs.writeFileSync(
    path.join(dir, "assets", "hero.png"),
    Buffer.from(PNG_64x64_BASE64, "base64")
  );
  return dir;
}

describe("MED-01: image ladder materialization", () => {
  let dir = "";
  beforeEach(() => {
    dir = tmpProject();
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("stores hash-addressed variants and returns srcset + picture markup", async () => {
    const ladder = await generateImageLadder({
      projectDir: dir,
      sourcePath: "assets/hero.png",
      widths: [32, 64],
      formats: ["webp", "jpeg"],
    });

    expect(ladder.width).toBe(64);
    expect(ladder.height).toBe(64);
    expect(ladder.variants.length).toBe(4); // 2 widths x 2 formats
    expect(ladder.lqip).toMatch(/^data:image\/jpeg;base64,/);
    expect(ladder.dominantColor).toMatch(/^#[0-9a-f]{6}$/);
    expect(ladder.srcset["webp"]).toContain("32w");
    expect(ladder.srcset["webp"]).toContain("64w");
    expect(ladder.pictureHtml).toContain("<picture>");
    expect(ladder.pictureHtml).toContain('width="64"');

    // Every variant is stored under assets/images with a hashed name.
    for (const variant of ladder.variants) {
      expect(variant.path).toMatch(/^assets\/images\/hero-\d+w\.(webp|jpeg)$/);
      expect(fs.existsSync(path.join(dir, variant.path))).toBe(true);
    }
  }, 30000);

  it("emits 2x variants when retina is requested", async () => {
    const ladder = await generateImageLadder({
      projectDir: dir,
      sourcePath: "assets/hero.png",
      widths: [16, 32],
      formats: ["webp"],
      retina: true,
    });
    const widths = ladder.variants.map((v) => v.width).sort((a, b) => a - b);
    expect(widths).toContain(16);
    expect(widths).toContain(32);
    expect(widths).toContain(64); // the 2x variant
  }, 30000);

  it("never enlarges: widths above the source size are dropped, not repeated", async () => {
    // The source is 64x64, so 128/256/512 would all encode the same image.
    const ladder = await generateImageLadder({
      projectDir: dir,
      sourcePath: "assets/hero.png",
      widths: [32, 64, 128, 256, 512],
      formats: ["webp"],
    });

    // One variant per distinct width - not one per requested width.
    expect(ladder.variants.length).toBe(2);
    const widths = ladder.variants.map((v) => v.width).sort((a, b) => a - b);
    expect(widths).toEqual([32, 64]);

    // The srcset lists every width exactly once.
    const entries = ladder.srcset["webp"].split(",").map((e) => e.trim());
    expect(entries.length).toBe(2);
    expect(new Set(entries).size).toBe(2);
    expect(ladder.srcset["webp"]).toBe(
      "assets/images/hero-32w.webp 32w, assets/images/hero-64w.webp 64w"
    );
  }, 30000);

  it("reuses the same file when the content is identical", async () => {
    const first = await generateImageLadder({
      projectDir: dir,
      sourcePath: "assets/hero.png",
      widths: [32],
      formats: ["webp"],
    });
    const second = await generateImageLadder({
      projectDir: dir,
      sourcePath: "assets/hero.png",
      widths: [32],
      formats: ["webp"],
    });
    expect(second.variants[0].path).toBe(first.variants[0].path);
  }, 30000);
});

describe("MED-01: nova media ladder CLI", () => {
  let dir = "";
  beforeEach(() => {
    dir = tmpProject();
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("generates the ladder and prints the picture markup", async () => {
    const result = await mediaProject(dir, {
      source: "assets/hero.png",
      widths: "32,64",
      formats: "webp,jpeg",
    });
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain("<picture>");
    expect(result.output).toContain("assets/images/hero-32w.webp");
  }, 30000);

  it("emits JSON when asked", async () => {
    const result = await mediaProject(dir, {
      source: "assets/hero.png",
      widths: "32",
      formats: "webp",
      json: true,
    });
    expect(result.exitCode).toBe(0);
    const body = JSON.parse(result.output) as {
      variants: unknown[];
      srcset: Record<string, string>;
      lqip: string | null;
    };
    expect(body.variants.length).toBe(1);
    expect(body.srcset["webp"]).toContain("32w");
    expect(body.lqip).toBeTruthy();
  }, 30000);

  it("reports a missing source as a configuration error", async () => {
    const result = await mediaProject(dir, { source: "assets/missing.png" });
    expect(result.exitCode).toBe(2);
  }, 30000);

  it("requires a source image", async () => {
    const result = await mediaProject(dir, {});
    expect(result.exitCode).toBe(2);
    expect(result.configError).toMatch(/requires a source image/);
  });
});
