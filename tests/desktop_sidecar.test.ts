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
function startSidecar(dir: string): Promise<{ port: number; studio: string; preview: string; proc: ChildProcess }> {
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
        resolve({ port: ready.port, studio: ready.studio, preview: ready.preview, proc });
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

  it.skipIf(!sidecarAvailable)("runs the preview on its own origin that cannot reach the Studio API (GAP-SEC-04 Phase B)", async () => {
    projectDir = tmpProject();
    const { port, preview } = await startSidecar(projectDir);

    expect(preview).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/$/);
    const previewPort = Number(new URL(preview).port);
    expect(previewPort).not.toBe(port);

    // The preview surface is served on the proxy origin.
    const page = await fetch(preview);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("hi");

    // The Studio shell and the project API are not proxied: the preview origin
    // cannot even attempt them, whatever a page there would do.
    const studio = await fetch(`${preview}__nova_studio`);
    expect(studio.status).toBe(404);
    const api = await fetch(`${preview}__nova_api/project`);
    expect(api.status).toBe(404);

    // The DevServer itself now requires the capability token for reads too.
    const untokened = await fetch(`http://127.0.0.1:${port}/__nova_api/project`);
    expect(untokened.status).toBe(401);

    // The Studio page still carries its token.
    const studioRes = await fetch(`http://127.0.0.1:${port}/__nova_studio`);
    expect(studioRes.status).toBe(200);
    expect(await studioRes.text()).toContain("__NOVA_CAPABILITY__");
  }, 40000);

  it.skipIf(!sidecarAvailable)("lets the preview reach the image utilities but not the project API (GAP-SEC-04 Phase B)", async () => {
    projectDir = tmpProject();
    const { port, preview } = await startSidecar(projectDir);

    // The preview origin can compute the image utilities (they are pure
    // read-and-compute calls, no Studio state behind them).
    const lqip = await fetch(`${preview}__nova_api/media/lqip`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sourcePath: "missing.png" }),
    });
    expect([200, 400].includes(lqip.status)).toBe(true);
    // A missing image is not an auth failure: the utility answered.
    if (lqip.status === 400) {
      const body = await lqip.json();
      expect(body.success).toBe(false);
    }

    // The recorders are still gated to POSTs.
    const getReplay = await fetch(`${preview}__nova_api/replay`);
    expect(getReplay.status).toBe(404);

    // Everything else of the API stays invisible from the preview origin.
    const status = await fetch(`${preview}__nova_api/status`);
    expect(status.status).toBe(404);

    // From the DevServer origin the utility is open page-side (it does not
    // need a capability token once reads are gated), so the same computed
    // placeholder power the Studio had is available to the preview page.
    const direct = await fetch(`http://127.0.0.1:${port}/__nova_api/media/image-info`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sourcePath: "missing.png" }),
    });
    expect(direct.status).toBe(400);
  }, 40000);

  it.skipIf(!sidecarAvailable)("relays canvas messages between the Studio and the separate preview", async () => {
    projectDir = tmpProject();
    const { port, preview } = await startSidecar(projectDir);

    // The preview subscribes through its own origin (the proxy forwards).
    const events = await fetch(`${preview}__nova_preview/events?role=preview`);
    expect(events.status).toBe(200);
    const reader = events.body!.getReader();
    const first = await reader.read();
    expect(Buffer.from(first.value!).toString()).toContain(": connected");

    const received = new Promise<string>((resolve) => {
      void (async () => {
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) return;
          const text = Buffer.from(chunk.value!).toString();
          if (text.startsWith("data:")) resolve(text.trim());
        }
      })();
    });

    // The Studio sends through the DevServer origin.
    const send = await fetch(`http://127.0.0.1:${port}/__nova_preview/send`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ role: "studio", message: { type: "nova:highlight", id: "e1" } }),
    });
    expect(send.status).toBe(204);

    const message = await received;
    expect(JSON.parse(message.slice(5))).toEqual({ type: "nova:highlight", id: "e1" });
    await reader.cancel();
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
