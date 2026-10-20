import * as fs from "node:fs";
import * as path from "node:path";
import { describe, it, expect, afterEach } from "vitest";
import { assetsProject } from "@nova/cli";

const createdDirs: string[] = [];

function tmpDir(prefix: string): string {
  const dir = path.join(process.cwd(), `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  fs.mkdirSync(dir, { recursive: true });
  createdDirs.push(dir);
  return dir;
}

function makeProject(): string {
  const root = tmpDir("tmp-assets-cli");
  fs.mkdirSync(path.join(root, "assets"), { recursive: true });
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.writeFileSync(path.join(root, "assets", "hero.png"), "hero-bytes");
  fs.writeFileSync(path.join(root, "assets", "orphan.png"), "orphan-bytes");
  fs.writeFileSync(
    path.join(root, "src", "App.nv"),
    `component App {\n  render {\n    view {\n      image(src: "assets/hero.png")\n    }\n  }\n}\n`
  );
  return root;
}

afterEach(() => {
  for (const dir of createdDirs.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

describe("nova assets — list", () => {
  it("lists assets with used/unused status", () => {
    const root = makeProject();
    const result = assetsProject(root);
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain("assets/hero.png");
    expect(result.output).toContain("assets/orphan.png");
    expect(result.output).toContain("1 unused");
    expect(result.output).toContain("used");
  });

  it("filters to unused assets with --unused", () => {
    const root = makeProject();
    const result = assetsProject(root, { unused: true });
    expect(result.output).toContain("assets/orphan.png");
    expect(result.output).not.toContain("assets/hero.png");
  });

  it("emits JSON on request", () => {
    const root = makeProject();
    const result = assetsProject(root, { json: true });
    const parsed = JSON.parse(result.output);
    expect(parsed.count).toBe(2);
    expect(parsed.unused).toEqual(["assets/orphan.png"]);
  });

  it("reports missing directories as a config error", () => {
    const result = assetsProject(path.join(process.cwd(), "definitely-missing-xyz"));
    expect(result.exitCode).toBe(2);
    expect(result.configError).toMatch(/not found/i);
  });
});

describe("nova assets — import", () => {
  it("imports a file and defaults to the assets directory", () => {
    const root = makeProject();
    const external = tmpDir("tmp-assets-src");
    const srcFile = path.join(external, "diagram.svg");
    fs.writeFileSync(srcFile, "<svg>diagram</svg>");

    const result = assetsProject(root, { subcommand: "import", files: [srcFile] });
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain("assets/diagram.svg");
    expect(fs.existsSync(path.join(root, "assets", "diagram.svg"))).toBe(true);
  });

  it("places the file under a subdirectory and honours --name", () => {
    const root = makeProject();
    const external = tmpDir("tmp-assets-src");
    const srcFile = path.join(external, "raw.bin");
    fs.writeFileSync(srcFile, "data");

    const result = assetsProject(root, {
      subcommand: "import",
      files: [srcFile],
      subdir: "media",
      name: "renamed.bin",
    });
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain("assets/media/renamed.bin");
    expect(fs.existsSync(path.join(root, "assets", "media", "renamed.bin"))).toBe(true);
  });

  it("reuses identical content instead of duplicating", () => {
    const root = makeProject();
    const external = tmpDir("tmp-assets-src");
    const srcFile = path.join(external, "logo.png");
    fs.writeFileSync(srcFile, "same-content");

    assetsProject(root, { subcommand: "import", files: [srcFile] });
    const second = assetsProject(root, { subcommand: "import", files: [srcFile] });
    expect(second.output).toContain("reused");
    const files = fs.readdirSync(path.join(root, "assets")).filter((f) => f.startsWith("logo"));
    expect(files).toEqual(["logo.png"]);
  });

  it("fails gracefully for a missing source file", () => {
    const root = makeProject();
    const result = assetsProject(root, { subcommand: "import", files: ["/no/such/file.png"] });
    // A missing input file is an invocation error (exit 2), not a project
    // finding (exit 1) — per the documented exit policy.
    expect(result.exitCode).toBe(2);
    expect(result.output).toContain("not found");
  });

  it("errors when no files are supplied", () => {
    const root = makeProject();
    const result = assetsProject(root, { subcommand: "import", files: [] });
    expect(result.exitCode).toBe(2);
    expect(result.configError).toMatch(/requires at least one file/);
  });
});

describe("nova assets — remove", () => {
  it("removes an unused asset", () => {
    const root = makeProject();
    const result = assetsProject(root, { subcommand: "remove", path: "assets/orphan.png" });
    expect(result.exitCode).toBe(0);
    expect(fs.existsSync(path.join(root, "assets", "orphan.png"))).toBe(false);
  });

  it("refuses to remove a referenced asset without --force", () => {
    const root = makeProject();
    const result = assetsProject(root, { subcommand: "remove", path: "assets/hero.png" });
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("src/App.nv");
    expect(fs.existsSync(path.join(root, "assets", "hero.png"))).toBe(true);
  });

  it("removes a referenced asset with --force", () => {
    const root = makeProject();
    const result = assetsProject(root, { subcommand: "remove", path: "assets/hero.png", force: true });
    expect(result.exitCode).toBe(0);
    expect(fs.existsSync(path.join(root, "assets", "hero.png"))).toBe(false);
  });

  it("reports a missing asset", () => {
    const root = makeProject();
    const result = assetsProject(root, { subcommand: "remove", path: "assets/nope.png" });
    expect(result.exitCode).toBe(1);
    expect(result.output).toMatch(/not found/);
  });

  it("requires a path", () => {
    const root = makeProject();
    const result = assetsProject(root, { subcommand: "remove" });
    expect(result.exitCode).toBe(2);
    expect(result.configError).toMatch(/requires an asset path/);
  });
});
