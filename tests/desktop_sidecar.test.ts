import { describe, it, expect, afterEach } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";

const SIDECAR = path.resolve("apps/desktop/sidecar/nova-sidecar.mjs");
const sidecarAvailable = fs.existsSync(SIDECAR) && fs.existsSync(path.resolve("packages/web-engine/dist/index.js"));

let child: ChildProcess | undefined;
let projectDir = "";

function tmpProject(): string {
  const dir = path.join(
    process.cwd(),
    `tmp-sidecar-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
  );
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "nova.project.json"),
    JSON.stringify({ name: "Sidecar", version: "0.1.0", schemaVersion: 1, entry: "src/index.nv" })
  );
  fs.writeFileSync(
    path.join(dir, "src", "index.nv"),
    'component App { render { view { text(content: "hi") } } }'
  );
  return dir;
}

/** Start the sidecar and wait for its ready line. */
function startSidecar(dir: string): Promise<{ port: number; studio: string; proc: ChildProcess }> {
  return new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, [SIDECAR, dir], { stdio: ["ignore", "pipe", "pipe"] });
    child = proc;
    let buffer = "";
    const timer = setTimeout(() => reject(new Error("the sidecar did not report a port in time")), 20000);
    proc.stdout?.on("data", (chunk: Buffer) => {
      buffer += chunk.toString();
      const newline = buffer.indexOf("\n");
      if (newline < 0) return;
      clearTimeout(timer);
      const line = buffer.slice(0, newline);
      try {
        const ready = JSON.parse(line);
        resolve({ port: ready.port, studio: ready.studio, proc });
      } catch (err) {
        reject(new Error(`the sidecar reported something unexpected: ${line}`));
      }
    });
    proc.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

afterEach(async () => {
  if (child && !child.killed) {
    child.kill("SIGTERM");
    await new Promise((r) => setTimeout(r, 300));
  }
  child = undefined;
  if (projectDir && fs.existsSync(projectDir)) {
    fs.rmSync(projectDir, { recursive: true, force: true });
  }
});

describe("PKG-01: the desktop sidecar", () => {
  it.skipIf(!sidecarAvailable)("reports the port and serves the Studio", async () => {
    projectDir = tmpProject();
    const { port, studio } = await startSidecar(projectDir);

    expect(port).toBeGreaterThan(0);
    expect(studio).toBe(`http://127.0.0.1:${port}/__nova_studio`);

    // The Studio is really served.
    const res = await fetch(studio);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Nova");
  }, 40000);

  it.skipIf(!sidecarAvailable)("serves the preview of the project", async () => {
    projectDir = tmpProject();
    const { port } = await startSidecar(projectDir);

    const res = await fetch(`http://127.0.0.1:${port}/`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("hi");
  }, 40000);

  it.skipIf(!sidecarAvailable)("stops when it is asked to", async () => {
    projectDir = tmpProject();
    const { port, proc } = await startSidecar(projectDir);

    const exited = new Promise<void>((resolve) => proc.once("exit", () => resolve()));
    proc.kill("SIGTERM");
    await exited;

    // The port is free again.
    await expect(fetch(`http://127.0.0.1:${port}/`)).rejects.toThrow();
  }, 40000);
});
