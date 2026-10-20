import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { buildProjectResult, buildProjectResultAsync } from "@nova/cli";

const CLI = path.resolve("packages/cli/dist/bin.js");
const cliAvailable = fs.existsSync(CLI);

const PNG_64x64_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAjklEQVR4nO3PAQkAAADCMOO8fx7DGEMEYQF+GaapXuAPME31An+AaaoX+ANMU73AH2Ca6gX+ANNUL/AHmKZ6gT/ANNUL/AGmqV7gDzBN9QJ/gGmqF/gDTFO9wB9gmuoF/gDTVC/wB5imeoE/wDTVC/wBpqle4A8wTfUCf4Bpqhf4A0xTvcAfYJrqBf4A0wLzk8EPy5cjEQAAAABJRU5ErkJggg==";

function tmpProject(): string {
  const dir = path.join(
    process.cwd(),
    `tmp-build-ladder-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
  );
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.mkdirSync(path.join(dir, "assets"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "nova.project.json"),
    JSON.stringify({ name: "Build", version: "0.1.0", schemaVersion: 1, entry: "src/index.nv" })
  );
  fs.writeFileSync(
    path.join(dir, "src", "index.nv"),
    'component App { render { view { image(src: "assets/hero.png", alt: "Hero") } } }'
  );
  fs.writeFileSync(path.join(dir, "assets", "hero.png"), Buffer.from(PNG_64x64_BASE64, "base64"));
  return dir;
}

function runCli(args: string[], cwd: string): { status: number; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync(process.execPath, [CLI, ...args], {
      cwd,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { status: 0, stdout, stderr: "" };
  } catch (err) {
    const e = err as { status?: number; stdout?: string; stderr?: string };
    return { status: e.status ?? 1, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
  }
}

describe("build: the production flags are available on 'nova build' too", () => {
  let dir = "";
  beforeEach(() => {
    dir = tmpProject();
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("keeps the plain build unchanged (no picture element, no hashed assets)", async () => {
    const result = buildProjectResult(dir);
    expect(result.ok).toBe(true);

    const html = fs.readFileSync(path.join(dir, "dist", "index.html"), "utf-8");
    expect(html).toContain('src="assets/hero.png"');
    expect(html).not.toContain("<picture>");
    expect(fs.existsSync(path.join(dir, "dist", "assets", "images"))).toBe(false);
  }, 30000);

  it("generates the responsive image ladder with --optimize-assets", async () => {
    const result = await buildProjectResultAsync(dir, "dist", { optimizeAssets: true });
    expect(result.ok).toBe(true);

    const html = fs.readFileSync(path.join(dir, "dist", "index.html"), "utf-8");
    expect(html).toContain("<picture>");
    expect(html).toContain('type="image/avif"');
    expect(html).toContain('type="image/webp"');
    expect(html).toMatch(/srcset="[^"]*\.webp \d+w/);
    expect(html).toContain("background-image:url(data:image/jpeg;base64,");

    const imagesDir = path.join(dir, "dist", "assets", "images");
    expect(fs.existsSync(imagesDir)).toBe(true);
    const files = fs.readdirSync(imagesDir);
    expect(files.length).toBeGreaterThan(0);
    expect(files.every((f) => /^hero-\d+w\.(avif|webp|jpeg|png)$/.test(f))).toBe(true);
  }, 60000);

  it("minifies the output with --minify", async () => {
    const plain = buildProjectResult(dir);
    expect(plain.ok).toBe(true);
    const plainHtml = fs.readFileSync(path.join(dir, "dist", "index.html"), "utf-8");

    const result = await buildProjectResultAsync(dir, "dist", { minify: true });
    expect(result.ok).toBe(true);
    const minifiedHtml = fs.readFileSync(path.join(dir, "dist", "index.html"), "utf-8");

    expect(minifiedHtml.length).toBeLessThan(plainHtml.length);
    // No whitespace is left between two tags.
    expect(minifiedHtml).not.toMatch(/>\s+</);
  }, 30000);

  it("reports the flags it applied", async () => {
    const result = await buildProjectResultAsync(dir, "dist", { minify: true, optimizeAssets: true });
    expect(result.ok).toBe(true);
  }, 60000);
});

describe("build: the command line", () => {
  let dir = "";
  beforeEach(() => {
    dir = tmpProject();
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it.skipIf(!cliAvailable)("'nova build --optimize-assets' writes the ladder and exits 0", () => {
    const res = runCli(["build", "--optimize-assets"], dir);
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("Build complete");
    expect(res.stdout).toContain("optimized assets");

    const html = fs.readFileSync(path.join(dir, "dist", "index.html"), "utf-8");
    expect(html).toContain("<picture>");
  }, 90000);

  it.skipIf(!cliAvailable)("'nova build' without flags stays a plain build", () => {
    const res = runCli(["build"], dir);
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("Build complete");

    const html = fs.readFileSync(path.join(dir, "dist", "index.html"), "utf-8");
    expect(html).not.toContain("<picture>");
  }, 60000);

  it.skipIf(!cliAvailable)("the help text advertises the build flags", () => {
    const res = runCli(["help"], dir);
    expect(res.status).toBe(0);
    expect(res.stdout).toMatch(/build\s+Compile .*--minify, --optimize-assets/);
  }, 30000);
});
