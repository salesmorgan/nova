import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { ProjectPipeline } from "@nova/web-engine";

const PNG_64x64_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAjklEQVR4nO3PAQkAAADCMOO8fx7DGEMEYQF+GaapXuAPME31An+AaaoX+ANMU73AH2Ca6gX+ANNUL/AHmKZ6gT/ANNUL/AGmqV7gDzBN9QJ/gGmqF/gDTFO9wB9gmuoF/gDTVC/wB5imeoE/wDTVC/wBpqle4A8wTfUCf4Bpqhf4A0xTvcAfYJrqBf4A0wLzk8EPy5cjEQAAAABJRU5ErkJggg==";

function tmpProject(): string {
  const dir = path.join(
    process.cwd(),
    `tmp-export-ladder-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
  );
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.mkdirSync(path.join(dir, "assets"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "nova.project.json"),
    JSON.stringify({ name: "Export", version: "0.1.0", schemaVersion: 1, entry: "src/index.nv" })
  );
  fs.writeFileSync(
    path.join(dir, "src", "index.nv"),
    'component App { render { view { image(src: "assets/hero.png", alt: "Hero") } } }'
  );
  fs.writeFileSync(path.join(dir, "assets", "hero.png"), Buffer.from(PNG_64x64_BASE64, "base64"));
  return dir;
}

describe("MED-01: export --optimize-assets emits a responsive picture", () => {
  let dir = "";
  beforeEach(() => {
    dir = tmpProject();
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("replaces the img with a <picture> ladder and writes hash-addressed variants", async () => {
    const result = await ProjectPipeline.exportAsync(dir, "dist", { optimizeAssets: true });
    expect(result.success).toBe(true);

    const html = fs.readFileSync(path.join(dir, "dist", "index.html"), "utf-8");
    expect(html).toContain("<picture>");
    expect(html).toContain('type="image/avif"');
    expect(html).toContain('type="image/webp"');
    expect(html).toMatch(/srcset="[^"]*\.webp \d+w/);
    // The LQIP placeholder is inlined as a background image.
    expect(html).toContain("background-image:url(data:image/jpeg;base64,");

    // The variants are written with hash-addressed names.
    const imagesDir = path.join(dir, "dist", "assets", "images");
    expect(fs.existsSync(imagesDir)).toBe(true);
    const files = fs.readdirSync(imagesDir);
    expect(files.length).toBeGreaterThan(0);
    expect(files.every((f) => /^hero-\d+w\.(avif|webp|jpeg|png)$/.test(f))).toBe(true);
  }, 60000);

  it("leaves the plain copy path alone without --optimize-assets", async () => {
    const result = await ProjectPipeline.exportAsync(dir, "dist", {});
    expect(result.success).toBe(true);
    const html = fs.readFileSync(path.join(dir, "dist", "index.html"), "utf-8");
    expect(html).toContain('src="assets/hero.png"');
    expect(html).not.toContain("<picture>");
  }, 30000);
});
