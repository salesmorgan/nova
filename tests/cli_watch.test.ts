import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { spawn } from "node:child_process";
import { watchProject } from "@nova/cli";

const CLI = path.resolve("packages/cli/dist/bin.js");
const cliAvailable = fs.existsSync(CLI);

function tmpDir(): string {
  const dir = path.join(
    process.cwd(),
    `tmp-cli-watch-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
  );
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.mkdirSync(path.join(dir, "assets"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "nova.project.json"),
    JSON.stringify({ name: "Watch", version: "0.1.0", schemaVersion: 1, entry: "src/index.nv" })
  );
  fs.writeFileSync(
    path.join(dir, "src", "index.nv"),
    'component App { render { view { text(content: "hi") } } }'
  );
  return dir;
}

async function waitFor(predicate: () => boolean, timeoutMs = 8000): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return false;
}

/**
 * Wait until the watcher is armed. A change made in the very tick the watcher
 * becomes ready is absorbed into its baseline, so the test yields to the
 * macrotask queue before it touches a file.
 */
async function armed(watcher: { ready: Promise<void> }): Promise<void> {
  await watcher.ready;
  await new Promise((r) => setTimeout(r, 0));
}

describe("cli watch mode (AST-01)", () => {
  let dir = "";

  beforeEach(() => {
    dir = tmpDir();
  });

  afterEach(() => {
    if (dir && fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  });

  it("checks the project once when the watch starts", () => {
    const results: any[] = [];
    const watcher = watchProject(dir, {}, (r) => results.push(r), { debounceMs: 50 });
    expect(results.length).toBe(1);
    expect(results[0].exitCode).toBe(0);
    watcher.stop();
  });

  it("re-checks when a source file changes", async () => {
    const results: any[] = [];
    const watcher = watchProject(dir, {}, (r) => results.push(r), { debounceMs: 50 });
    await armed(watcher);
    expect(results.length).toBe(1);

    fs.writeFileSync(path.join(dir, "src", "index.nv"), 'component App { render { view {');

    const rechecked = await waitFor(() => results.length >= 2);
    expect(rechecked).toBe(true);
    // The broken source is reported by the re-check.
    expect(results[results.length - 1].errors).toBeGreaterThan(0);
    watcher.stop();
  });

  it("re-checks when the suppression config (nova.toml) changes", async () => {
    const results: any[] = [];
    const watcher = watchProject(dir, {}, (r) => results.push(r), { debounceMs: 50 });
    await armed(watcher);
    expect(results.length).toBe(1);

    fs.writeFileSync(path.join(dir, "nova.toml"), '[diagnostics]\n"NOVA-LANG-2006" = "off"\n');

    const rechecked = await waitFor(() => results.length >= 2);
    expect(rechecked).toBe(true);
    watcher.stop();
  });

  it("re-checks when the manifest changes", async () => {
    const results: any[] = [];
    const watcher = watchProject(dir, {}, (r) => results.push(r), { debounceMs: 50 });
    await armed(watcher);
    expect(results.length).toBe(1);

    fs.writeFileSync(
      path.join(dir, "nova.project.json"),
      JSON.stringify({ name: "Watch2", version: "0.1.0", schemaVersion: 1, entry: "src/index.nv" })
    );

    const rechecked = await waitFor(() => results.length >= 2);
    expect(rechecked).toBe(true);
    watcher.stop();
  });

  it("re-checks when an asset is added", async () => {
    const results: any[] = [];
    const watcher = watchProject(dir, {}, (r) => results.push(r), { debounceMs: 50 });
    await armed(watcher);
    expect(results.length).toBe(1);

    fs.writeFileSync(path.join(dir, "assets", "logo.png"), Buffer.from("x"));

    const rechecked = await waitFor(() => results.length >= 2);
    expect(rechecked).toBe(true);
    watcher.stop();
  });

  it("ignores the heavy build folders", async () => {
    const results: any[] = [];
    const watcher = watchProject(dir, {}, (r) => results.push(r), { debounceMs: 50 });
    await armed(watcher);
    expect(results.length).toBe(1);

    fs.mkdirSync(path.join(dir, "node_modules", "left-pad"), { recursive: true });
    fs.writeFileSync(path.join(dir, "node_modules", "left-pad", "package.json"), '{"name":"left-pad"}');
    fs.mkdirSync(path.join(dir, "dist"), { recursive: true });
    fs.writeFileSync(path.join(dir, "dist", "index.html"), "<html></html>");

    // Give the watcher more than enough time to notice a change it must ignore.
    await new Promise((r) => setTimeout(r, 1500));
    expect(results.length).toBe(1);
    watcher.stop();
  });

  it("stops watching when it is stopped", async () => {
    const results: any[] = [];
    const watcher = watchProject(dir, {}, (r) => results.push(r), { debounceMs: 50 });
    await armed(watcher);
    watcher.stop();

    fs.writeFileSync(path.join(dir, "src", "index.nv"), 'component App { render { view {');

    await new Promise((r) => setTimeout(r, 800));
    expect(results.length).toBe(1);
  });
});

describe("cli watch mode: the command line", () => {
  let dir = "";

  beforeEach(() => {
    dir = tmpDir();
  });

  afterEach(() => {
    if (dir && fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  });

  it.skipIf(!cliAvailable)("'nova check --watch' watches instead of falling into another command", async () => {
    const child = spawn(process.execPath, [CLI, "check", "--watch"], { cwd: dir });
    let out = "";
    child.stdout.on("data", (d: Buffer) => {
      out += d.toString();
    });
    child.stderr.on("data", (d: Buffer) => {
      out += d.toString();
    });

    try {
      const started = await waitFor(() => out.includes("Watching for changes"), 10000);
      expect(started, `the watch mode never started: ${out}`).toBe(true);
      // The `break` of the check command used to sit inside the else branch,
      // so the watch mode fell through into `nova media --watch`.
      expect(out).not.toContain("Unknown 'nova media' subcommand");
      expect(out).not.toContain("Unknown option");

      // A change is picked up while the watcher runs.
      fs.writeFileSync(path.join(dir, "src", "index.nv"), 'component App { render { view {');
      const rechecked = await waitFor(() => out.includes("re-checked"), 10000);
      expect(rechecked, `the change was not picked up: ${out}`).toBe(true);
    } finally {
      child.kill("SIGINT");
      await new Promise((r) => setTimeout(r, 300));
      if (!child.killed) child.kill();
    }
  }, 30000);
});
