import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  AnalysisScheduler,
  analyzeDocument,
  DevServer,
} from "@nova/web-engine";

const WORKER_SCRIPT = path.resolve("packages/web-engine/dist/analysis.worker.js");

const GOOD = 'component App { render { view { text(content: "Hello") } } }';
const BAD = 'component App { render { view { text(content: "oops) } } }';

function tmpProject(): string {
  const root = path.join(
    process.cwd(),
    `tmp-rt01-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
  );
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "nova.project.json"),
    JSON.stringify({ name: "Rt01", version: "0.1.0", schemaVersion: 1, entry: "src/index.nv" }),
    "utf-8"
  );
  fs.writeFileSync(path.join(root, "src", "index.nv"), GOOD, "utf-8");
  return root;
}

function makeWorkerScript(label: string): string {
  const file = path.join(
    process.cwd(),
    `rt01-worker-${label}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.cjs`
  );
  fs.writeFileSync(file, label === "broken" ? "})))((" : "console.log(1+1)");
  return file;
}

let dir = "";
let server: DevServer;

// Each test gets its own port: undici pools keep-alive sockets per origin, and
// a POST to a recycled origin can hit a socket the killed server already closed.
const portCounter = { next: 3488 };
let port = 0;

beforeEach(async () => {
  dir = tmpProject();
  server = new DevServer();
  port = portCounter.next++; await server.start(path.join(dir, "src", "index.nv"), port);
});

afterEach(async () => {
  await server.stop();
  if (dir && fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("GAP-RT-01 Phase B: analyzeDocument", () => {
  it("produces identical results to the live parse path", () => {
    const good = analyzeDocument({ uri: "App.nv", text: GOOD });
    expect(good.componentName).toBe("App");
    expect(good.diagnostics).toEqual([]);
    expect(good.root?.tag).toBe("view");
    expect(good.parseMs).toBeGreaterThanOrEqual(0);

    const bad = analyzeDocument({ uri: "App.nv", text: BAD });
    expect(bad.diagnostics.length).toBeGreaterThan(0);
    expect(bad.diagnostics.some((d) => d.severity === "error")).toBe(true);
  });
});

describe("GAP-RT-01 Phase B: inline scheduler", () => {
  it("stays inline when no worker exists and matches analyzeDocument", async () => {
    const scheduler = new AnalysisScheduler({ forceInline: true });
    expect(scheduler.mode).toBe("unstarted");
    const result = await scheduler.analyze({ uri: "App.nv", text: BAD });
    expect(result.diagnostics.length).toBeGreaterThan(0);
    expect(scheduler.mode).toBe("inline");
    const stats = scheduler.stats();
    expect(stats.mode).toBe("inline");
    expect(stats.completed).toBe(0); // worker-only counter
    expect(stats.lastParseMs).toBeGreaterThanOrEqual(0);
    await scheduler.dispose();
  });

  it("falls back to inline on a broken worker script and reports the failure", async () => {
    const scheduler = new AnalysisScheduler({ workerScript: makeWorkerScript("broken") });
    const result = await scheduler.analyze({ uri: "App.nv", text: GOOD });
    expect(result.componentName).toBe("App");
    expect(scheduler.mode).toBe("inline");
    expect(scheduler.inlineFailures).toBe(1);
    await scheduler.dispose();
  });

  it("honours per-call forceInline without trying a worker", async () => {
    const scheduler = new AnalysisScheduler();
    const result = await scheduler.analyze({ uri: "App.nv", text: GOOD }, { forceInline: true });
    expect(result.componentName).toBe("App");
    expect(scheduler.mode).toBe("inline");
    await scheduler.dispose();
  });
});

const workerAvailable = fs.existsSync(WORKER_SCRIPT);

const describeWorker = workerAvailable ? describe : describe.skip;

describeWorker("GAP-RT-01 Phase B: real analysis worker", () => {
    it("runs analysis off-thread and matches inline results", async () => {
      const scheduler = new AnalysisScheduler({ workerScript: WORKER_SCRIPT, idleTimeoutMs: 500 });
      expect(scheduler.mode).toBe("unstarted");
      const viaWorker = await scheduler.analyze({ uri: "App.nv", text: GOOD });
      const inline = analyzeDocument({ uri: "App.nv", text: GOOD });
      expect(scheduler.mode).toBe("worker");
      expect(viaWorker.componentName).toBe(inline.componentName);
      expect(viaWorker.root).toEqual(inline.root);
      expect(viaWorker.diagnostics).toEqual(inline.diagnostics);

      const bad = await scheduler.analyze({ uri: "App.nv", text: BAD });
      expect(bad.diagnostics.length).toBeGreaterThan(0);
      const stats = scheduler.stats();
      expect(stats.completed).toBe(2);
      expect(stats.mode).toBe("worker");
      await scheduler.dispose();
    });
  }
);

describe("GAP-RT-01 Phase B: DevServer wiring", () => {
  it("POST /__nova_api/analyze returns diagnostics and stats include the scheduler", async () => {
    const bad = await fetch(`http://127.0.0.1:${port}/__nova_api/analyze`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: BAD }),
    });
    expect(bad.status).toBe(200);
    const badBody = (await bad.json()) as any;
    expect(badBody.success).toBe(true);
    expect(badBody.diagnostics.length).toBeGreaterThan(0);
    expect(["worker", "inline"]).toContain(badBody.mode);

    const good = await fetch(`http://127.0.0.1:${port}/__nova_api/analyze`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: GOOD, uri: "App.nv" }),
    });
    const goodBody = (await good.json()) as any;
    expect(goodBody.success).toBe(true);
    expect(goodBody.componentName).toBe("App");
    expect(goodBody.diagnostics).toEqual([]);

    const status = await fetch(`http://127.0.0.1:${port}/__nova_api/status`);
    const statusBody = (await status.json()) as any;
    expect(statusBody.analysis).toBeDefined();
    expect(["worker", "inline"]).toContain(statusBody.analysis.mode);
    expect(statusBody.analysis.lastParseMs).toBeGreaterThanOrEqual(0);
  });

  it("rejects malformed/non-string and oversized payloads", async () => {
    const missing = await fetch(`http://127.0.0.1:${port}/__nova_api/analyze`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ nope: true }),
    });
    expect(missing.status).toBe(400);

    const huge = await fetch(`http://127.0.0.1:${port}/__nova_api/analyze`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "x".repeat(2_000_001) }),
    });
    expect(huge.status).toBe(413);
  });

  it("exposes analysisSource programmatically", async () => {
    const result = await server.analyzeSource(BAD, { uri: "src/index.nv" });
    expect(result.diagnostics.length).toBeGreaterThan(0);
    expect((server.getAnalysisScheduler() as AnalysisScheduler).mode).toBeDefined();
  });
});
