import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { Bundler, createBundler } from "@nova/bundler";
import { CancellationTokenSource } from "@nova/core";

let dir = "";

function tmpProject(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nova-bundler-"));
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.mkdirSync(path.join(root, "assets"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "nova.project.json"),
    JSON.stringify({ name: "Bundler", version: "0.1.0", schemaVersion: 1, entry: "src/index.nv" })
  );
  fs.writeFileSync(
    path.join(root, "src", "index.nv"),
    'component App { render { view { text(content: "hi") } } }'
  );
  return root;
}

function writeEntry(root: string, code: string): string {
  const entry = path.join(root, "src", "island.ts");
  fs.writeFileSync(entry, code);
  return entry;
}

describe("@nova/bundler", () => {
  beforeEach(() => {
    dir = tmpProject();
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("bundles a plain TS entry to ESM", async () => {
    const entry = writeEntry(dir, 'export const msg: string = "hello";\nexport function shout(): string { return msg.toUpperCase(); }\n');
    const bundler = new Bundler();
    const out = await bundler.bundle({
      kind: "bundle.entry",
      entry,
      params: { format: "esm", minify: true },
    });
    expect(out.format).toBe("esm");
    expect(out.cached).toBe(false);
    const text = Buffer.from(out.bytes).toString("utf8");
    expect(text).toContain("hello");
    expect(text).not.toContain("function shout");
    expect(out.meta?.warnings).toEqual([]);
    expect(out.meta?.errors).toEqual([]);
  });

  it("caches by content + params and reports the hit", async () => {
    const entry = writeEntry(dir, "export const n: number = 42;\n");
    const bundler = new Bundler();
    const params = { format: "esm" as const };
    const first = await bundler.bundle({ kind: "bundle.entry", entry, params });
    const second = await bundler.bundle({ kind: "bundle.entry", entry, params });
    expect(first.cached).toBe(false);
    expect(second.cached).toBe(true);
    expect(second.hash).toBe(first.hash);
    // Changing the params changes the output.
    const withMinify = await bundler.bundle({ kind: "bundle.entry", entry, params: { ...params, minify: true } });
    expect(withMinify.cached).toBe(false);
    // Changing the source changes the hash.
    fs.writeFileSync(entry, "export const n: number = 43;\n");
    const edited = await bundler.bundle({ kind: "bundle.entry", entry, params });
    expect(edited.cached).toBe(false);
    expect(edited.hash).not.toBe(first.hash);
  });

  it("honors cancellation", async () => {
    const entry = writeEntry(dir, "export const x = 1;\n");
    const bundler = new Bundler();
    const source = new CancellationTokenSource();
    source.cancel();
    await expect(
      bundler.bundle({ kind: "bundle.entry", entry, params: {}, token: source.token })
    ).rejects.toThrow(/cancelled/i);
  });

  it("throws a clear error for a missing entry", async () => {
    const bundler = new Bundler();
    await expect(
      bundler.bundle({
        kind: "bundle.entry",
        entry: path.join(dir, "src", "missing.ts"),
        params: {},
      })
    ).rejects.toThrow(/entry/i);
  });

  it("bundles a CSS entry natively (no ESM wrapper)", async () => {
    const cssEntry = path.join(dir, "src", "theme.css");
    fs.writeFileSync(cssEntry, "body { color: #0f172a; } .card { padding: 1rem 2rem; }");
    const bundler = new Bundler();
    const out = await bundler.bundle({ kind: "bundle.entry", entry: cssEntry, params: { minify: true } });
    const text = Buffer.from(out.bytes).toString("utf8");
    expect(text).toContain("#0f172a");
    expect(text).toContain(".card{padding:1rem 2rem}");
    expect(text).not.toContain("export");
  });

  it("implements the build API surface", async () => {
    const bundler = createBundler();
    expect(bundler).toBeInstanceOf(Bundler);
    const entry = writeEntry(dir, "export const y = 2;\n");
    await bundler.bundle({ kind: "bundle.entry", entry, params: {} });
    const stats = bundler.getStats();
    expect(stats.entries).toBe(1);
    bundler.clearCache();
    expect(bundler.getStats().entries).toBe(0);
  });
});

describe("DevServer.bundleSource", () => {
  beforeEach(() => {
    dir = tmpProject();
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("bundles an entry and stores it in the asset store under a content hash", async () => {    const entry = writeEntry(dir, 'export const label: string = "island";\n');
    const { DevServer } = await import("@nova/web-engine");
    const server = new DevServer();
    await server.start(path.join(dir, "src", "index.nv"), 0);
    try {
      const first = await server.bundleSource(entry, { format: "esm", minify: true });
      expect(first.bytes).toBeGreaterThan(0);
      expect(first.warnings).toEqual([]);
      expect(first.path).toMatch(/^\/assets\/bundles\/.+\.js$/);
      const expected = path.join(dir, "assets", "bundles", path.basename(first.path));
      expect(fs.existsSync(expected)).toBe(true);
      expect(fs.readFileSync(expected, "utf8")).toContain("island");

      const second = await server.bundleSource(entry, { format: "esm", minify: true });
      expect(second.cached).toBe(true);
      expect(second.hash).toBe(first.hash);
      expect(second.path).toBe(first.path);

      const bundleStats = server.getBundlerStats();
      expect(bundleStats?.entries).toBe(1);
    } finally {
      await server.stop();
    }
  });

  it("tree-shakes unused imports from dependencies", async () => {
    const dep = path.join(dir, "src", "dep.ts");
    fs.writeFileSync(dep, "export const used = 1;\nexport const unused = 2;\n");
    const entry = writeEntry(dir, 'import { used } from "./dep";\nexport const label: string = "island-" + used;\n');
    const { DevServer } = await import("@nova/web-engine");
    const server = new DevServer();
    await server.start(path.join(dir, "src", "index.nv"), 0);
    try {
      const res = await server.bundleSource(entry, { format: "esm", minify: true });
      const text = fs.readFileSync(path.join(dir, "assets", "bundles", path.basename(res.path)), "utf8");
      expect(text).toContain("island");
      expect(text).not.toContain("unused");
    } finally {
      await server.stop();
    }
  });
});
