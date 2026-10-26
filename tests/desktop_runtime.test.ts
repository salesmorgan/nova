import { describe, it, expect, beforeAll, afterAll } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import type { ChildProcess } from "node:child_process";

const runtimeScript = path.resolve("apps/desktop/scripts/package-runtime.mjs");
const available =
  fs.existsSync(runtimeScript) &&
  fs.existsSync(path.resolve("packages/web-engine/dist/index.js")) &&
  fs.existsSync(path.resolve("packages/cli/dist/update.js"));

let workDir = "";
let runtimeDir = "";
let projectDir = "";
let child: ChildProcess | undefined;

beforeAll(() => {
  if (!available) return;
  workDir = fs.mkdtempSync(path.join(os.tmpdir(), "nova-runtime-"));
  runtimeDir = path.join(workDir, "runtime");
  const result = spawnSync(process.execPath, [runtimeScript, "--out", runtimeDir], {
    cwd: process.cwd(),
    encoding: "utf-8",
  });
  if (result.status !== 0) {
    throw new Error(`package-runtime failed: ${result.stderr || result.stdout}`);
  }
  projectDir = path.join(workDir, "project");
  fs.mkdirSync(path.join(projectDir, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(projectDir, "nova.project.json"),
    JSON.stringify({ name: "Runtime", version: "0.1.0", schemaVersion: 1, entry: "src/index.nv" })
  );
  fs.writeFileSync(
    path.join(projectDir, "src", "index.nv"),
    'component App { render { view { text(content: "self-contained") } } }'
  );
}, 180_000);

afterAll(async () => {
  if (child && !child.killed) {
    const proc = child;
    await new Promise<void>((resolve) => {
      const done = (): void => resolve();
      proc.once("exit", done);
      proc.kill();
      setTimeout(done, 5_000);
    });
  }
  if (workDir && fs.existsSync(workDir)) {
    fs.rmSync(workDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

function startPackagedSidecar(): Promise<{ port: number; proc: ChildProcess }> {
  return new Promise((resolve, reject) => {
    const node = path.join(runtimeDir, "node", process.platform === "win32" ? "node.exe" : "node");
    const proc = spawn(node, [path.join(runtimeDir, "app", "nova-sidecar.cjs"), projectDir], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    child = proc;
    let buffer = "";
    const timer = setTimeout(() => reject(new Error("the packaged sidecar did not report a port")), 30_000);
    proc.stdout?.on("data", (chunk: Buffer) => {
      buffer += chunk.toString();
      const newline = buffer.indexOf("\n");
      if (newline < 0) return;
      clearTimeout(timer);
      const ready = JSON.parse(buffer.slice(0, newline));
      resolve({ port: ready.port, proc });
    });
    proc.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

describe("F-76: the self-contained desktop runtime", () => {
  it.skipIf(!available)("assembles the bundled Node, the sidecar bundle and the manifest", () => {
    const node = path.join(runtimeDir, "node", process.platform === "win32" ? "node.exe" : "node");
    expect(fs.existsSync(node)).toBe(true);
    expect(fs.existsSync(path.join(runtimeDir, "app", "nova-sidecar.cjs"))).toBe(true);
    expect(fs.existsSync(path.join(runtimeDir, "app", "node_modules", "esbuild", "package.json"))).toBe(true);
    expect(fs.existsSync(path.join(runtimeDir, "worker-code", "image-worker.js"))).toBe(true);

    const manifest = JSON.parse(fs.readFileSync(path.join(runtimeDir, "runtime.json"), "utf-8"));
    expect(manifest.node.version).toBe(process.version);
    expect(manifest.node.path).toBe(process.platform === "win32" ? "node/node.exe" : "node/node");
    expect(manifest.sidecar.bytes).toBeGreaterThan(100_000);
    expect(manifest.sidecar.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(manifest.esbuild.version).toMatch(/^\d+\./);
    expect(manifest.mediaWorker).toBe(true);
  });

  it.skipIf(!available)("runs with the bundled Node and serves the project", async () => {
    const { port } = await startPackagedSidecar();
    const res = await fetch(`http://127.0.0.1:${port}/`);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("self-contained");
    const studio = await fetch(`http://127.0.0.1:${port}/__nova_studio`);
    expect(studio.status).toBe(200);
  }, 60_000);
});
