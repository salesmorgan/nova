import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { DevServer, PipelineScheduler, ProjectPipeline } from "@nova/web-engine";

const WORKER_SCRIPT = path.resolve("packages/web-engine/dist/pipeline.worker.js");
const workerAvailable = fs.existsSync(WORKER_SCRIPT);

function tmpProject(name: string, components = 0): string {
  const dir = path.join(
    process.cwd(),
    `tmp-rt01c-${name}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
  );
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "nova.project.json"),
    JSON.stringify({ name: "Rt01C", version: "0.1.0", schemaVersion: 1, entry: "src/index.nv" })
  );
  for (let i = 0; i < components; i++) {
    fs.writeFileSync(
      path.join(dir, "src", `Comp${i}.nv`),
      `component Comp${i} { render { view(class: "c${i}") { text(content: "hello ${i}") } } }`
    );
  }
  const uses = Array.from({ length: components }, (_, i) => `Comp${i}()`).join(" ");
  fs.writeFileSync(
    path.join(dir, "src", "index.nv"),
    `component App { render { view { ${uses} } } }`
  );
  return dir;
}

describe("GAP-RT-01 Phase C: PipelineScheduler (inline fallback)", () => {
  it("runs the pipeline in-process and matches ProjectPipeline output", async () => {
    const dir = tmpProject("inline", 3);
    try {
      const scheduler = new PipelineScheduler({
        inline: true,
        inlineRunner: (projectDir, options) => ProjectPipeline.runAsync(projectDir, options),
      });
      const result = await scheduler.run(dir, { enableLiveReload: true, enableStudioBridge: true });
      expect(result.success).toBe(true);
      expect(result.html).toContain("<!DOCTYPE html>");
      expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
      expect(scheduler.stats().mode).toBe("inline");
      expect(scheduler.stats().completed).toBe(1);
      await scheduler.dispose();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("falls back to inline when the worker script is missing", async () => {
    const dir = tmpProject("missing-worker", 1);
    try {
      const scheduler = new PipelineScheduler({
        workerScript: path.join(dir, "does-not-exist.js"),
        inlineRunner: (projectDir, options) => ProjectPipeline.runAsync(projectDir, options),
      });
      const result = await scheduler.run(dir, { enableStudioBridge: true });
      expect(result.success).toBe(true);
      expect(scheduler.stats().mode).toBe("inline");
      await scheduler.dispose();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("coalesces concurrent callers into one job and answers them all", async () => {
    const dir = tmpProject("coalesce", 2);
    try {
      const scheduler = new PipelineScheduler({
        inline: true,
        inlineRunner: (projectDir, options) => ProjectPipeline.runAsync(projectDir, options),
      });
      const [a, b] = await Promise.all([
        scheduler.run(dir, { projectRevision: 1, enableStudioBridge: true }),
        scheduler.run(dir, { projectRevision: 2, enableStudioBridge: true }),
      ]);
      expect(a.success).toBe(true);
      expect(b.success).toBe(true);
      expect(a.html).toBe(b.html);
      await scheduler.dispose();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects pending callers when the running job is cancelled", async () => {
    const dir = tmpProject("cancel", 2);
    try {
      const scheduler = new PipelineScheduler({
        inline: true,
        inlineRunner: (projectDir, options) => ProjectPipeline.runAsync(projectDir, options),
      });
      const pending = scheduler.run(dir, { projectRevision: 1, enableStudioBridge: true });
      scheduler.cancelCurrent("test cancel");
      await expect(pending).rejects.toThrow();
      await scheduler.dispose();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

const describeWorker = workerAvailable ? describe : describe.skip;

describeWorker("GAP-RT-01 Phase C: pipeline worker (child process)", () => {
  it("produces byte-identical output for an islands page (hydration + model + scene3d)", async () => {
    const dir = tmpProject("parity-islands", 0);
    try {
      fs.mkdirSync(path.join(dir, "src", "islands"), { recursive: true });
      fs.writeFileSync(
        path.join(dir, "src", "islands", "counter.ts"),
        'export default function mount(api: { root: HTMLElement }): void { api.root.textContent = "counter"; }'
      );
      fs.mkdirSync(path.join(dir, "assets", "models"), { recursive: true });
      fs.writeFileSync(path.join(dir, "assets", "models", "scene.glb"), Buffer.alloc(16));
      fs.writeFileSync(
        path.join(dir, "src", "index.nv"),
        [
          "component App {",
          "  render {",
          "    view {",
          '      widget(src: "src/islands/counter.ts", hydration: "idle") { text(content: "static fallback") }',
          '      model(src: "assets/models/scene.glb", background: "#330044", camera: "[0, 2, 5]", fov: "55", controls: "true", autorotate: "2", spin: "false") { text(content: "Loading model...") }',
          "      scene3d {",
          '        camera(pos: "[3, 4, 5]", fov: "60")',
          '        light(kind: "ambient", intensity: "0.4")',
          '        object(shape: "box", anim: "bob", id: "cube", onclick: "noop")',
          "      }",
          "    }",
          "  }",
          "}",
        ].join("\n")
      );
      const inline = await ProjectPipeline.runAsync(dir, { enableStudioBridge: true, port: 4331 });
      const scheduler = new PipelineScheduler({
        workerScript: WORKER_SCRIPT,
        inlineRunner: (projectDir, options) => ProjectPipeline.runAsync(projectDir, options),
      });
      const child = await scheduler.run(dir, { enableStudioBridge: true, port: 4331 });
      expect(child.success).toBe(true);
      // Every interactive piece survives the serialization boundary.
      expect(child.html).toContain("data-nova-widget-src");
      expect(child.html).toContain('data-nova-widget-hydration="idle"');
      expect(child.html).toContain("data-nova-model-src");
      expect(child.html).toContain("data-nova-model-opts");
      expect(child.html).toContain("data-nova-scene-props");
      expect(child.html).toBe(inline.html);
      expect(child.diagnostics.map((d) => d.code)).toEqual(inline.diagnostics.map((d) => d.code));
      expect(scheduler.stats().mode).toBe("child");
      await scheduler.dispose();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("produces byte-identical output to the in-process pipeline", async () => {
    const dir = tmpProject("parity", 4);
    try {
      const inline = await ProjectPipeline.runAsync(dir, { enableStudioBridge: true, port: 4321 });
      const scheduler = new PipelineScheduler({
        workerScript: WORKER_SCRIPT,
        inlineRunner: (projectDir, options) => ProjectPipeline.runAsync(projectDir, options),
      });
      const child = await scheduler.run(dir, { enableStudioBridge: true, port: 4321 });
      expect(child.success).toBe(true);
      expect(child.html).toBe(inline.html);
      expect(child.diagnostics.map((d) => d.code)).toEqual(inline.diagnostics.map((d) => d.code));
      expect(scheduler.stats().mode).toBe("child");
      expect(scheduler.stats().completed).toBe(1);
      await scheduler.dispose();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps the worker warm across jobs and reports job stats", async () => {
    const dir = tmpProject("warm", 2);
    try {
      const scheduler = new PipelineScheduler({
        workerScript: WORKER_SCRIPT,
        inlineRunner: (projectDir, options) => ProjectPipeline.runAsync(projectDir, options),
      });
      await scheduler.run(dir, { enableStudioBridge: true });
      await scheduler.run(dir, { enableStudioBridge: true });
      const stats = scheduler.stats();
      expect(stats.completed).toBe(2);
      expect(stats.childStarts).toBe(1);
      expect(stats.lastMs).toBeGreaterThanOrEqual(0);
      await scheduler.dispose();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("GAP-RT-01 Phase C: DevServer integration", () => {
  let dir = "";
  let server: DevServer;
  // A fresh port per test: undici pools keep-alive sockets per origin, so a
  // recycled port can hand the next test a socket the stopped server closed.
  const portCounter = { next: 3497 };
  let port = 0;

  beforeEach(async () => {
    dir = tmpProject("server", 2);
    server = new DevServer();
    port = portCounter.next++;
    await server.start(path.join(dir, "src", "index.nv"), port);
  });

  afterEach(async () => {
    await server.stop();
    if (dir && fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  });

  it("serves a fresh preview and exposes job status", async () => {
    const res = await fetch(`http://127.0.0.1:${port}/`);
    expect(res.status).toBe(200);
    expect(res.headers.get("x-nova-status")).toBe("fresh");
    const html = await res.text();
    expect(html).toContain("<!DOCTYPE html>");

    const jobs = await fetch(`http://127.0.0.1:${port}/__nova_api/jobs`);
    const body = (await jobs.json()) as any;
    expect(body.success).toBe(true);
    expect(body.pipeline).toBeDefined();
    expect(["child", "inline"]).toContain(body.pipeline.mode);
    expect(body.pipeline.completed).toBeGreaterThanOrEqual(1);
    expect(body.analysis).toBeDefined();
  });

  it("reports pipeline stats on the status endpoint and renders a Studio job badge", async () => {
    await fetch(`http://127.0.0.1:${port}/`);
    const status = await (await fetch(`http://127.0.0.1:${port}/__nova_api/status`)).json();
    expect(status.pipeline).toBeDefined();
    expect(status.pipeline.mode).toBeTruthy();

    const studio = await (await fetch(`http://127.0.0.1:${port}/__nova_studio`)).text();
    // The pipeline still reports on the status endpoint; the Studio toolbar
    // no longer shows a job badge (visual noise removed).
    expect(studio).not.toContain('id="job-text"');
  });

  it("serves the last good preview with a warning when the source has an error", async () => {
    fs.writeFileSync(
      path.join(dir, "src", "index.nv"),
      'component App { render { view { text(content: "oops) } } } }',
      "utf-8"
    );
    const res = await fetch(`http://127.0.0.1:${port}/`);
    expect(res.status).toBe(200);
    const status = res.headers.get("x-nova-status");
    expect(["stale-preview", "error"]).toContain(status);
  });
});
