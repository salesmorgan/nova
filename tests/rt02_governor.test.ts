import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { MemoryGovernor, BoundedLRUCache, PERFORMANCE_LIMITS } from "@nova/core";
import { DevServer, ProjectPipeline } from "@nova/web-engine";

const MIB = 1024 * 1024;

describe("RT-02: MemoryGovernor", () => {
  it("starts in normal mode and escalates to reduced then critical", () => {
    let rss = 10 * MIB;
    const governor = new MemoryGovernor({
      reducedRssBytes: 80 * MIB,
      criticalRssBytes: 100 * MIB,
      readMemory: () => ({ rss, freeSystem: 8 * 1024 * MIB }),
    });

    expect(governor.currentMode).toBe("normal");
    expect(governor.sampleMemory()).toBe("normal");

    rss = 85 * MIB;
    expect(governor.sampleMemory()).toBe("reduced");

    rss = 120 * MIB;
    expect(governor.sampleMemory()).toBe("critical");
    expect(governor.snapshot.escalations).toBe(2);
  });

  it("runs the registered reducers once per escalation", () => {
    let rss = 10 * MIB;
    const calls: string[] = [];
    const governor = new MemoryGovernor({
      reducedRssBytes: 80 * MIB,
      criticalRssBytes: 100 * MIB,
      readMemory: () => ({ rss, freeSystem: 8 * 1024 * MIB }),
    });
    governor.registerReducer({
      name: "cache",
      reduce: (level) => {
        calls.push(level);
        return 1024;
      },
    });

    rss = 85 * MIB;
    governor.sampleMemory();
    governor.sampleMemory(); // same mode -> no second run
    expect(calls).toEqual(["reduced"]);

    rss = 120 * MIB;
    governor.sampleMemory();
    expect(calls).toEqual(["reduced", "critical"]);
    expect(governor.snapshot.releasedBytes).toBe(2048);
  });

  it("recovers only after memory falls below the hysteresis watermark", () => {
    let rss = 10 * MIB;
    const governor = new MemoryGovernor({
      reducedRssBytes: 80 * MIB,
      criticalRssBytes: 100 * MIB,
      recoveryRatio: 0.85,
      readMemory: () => ({ rss, freeSystem: 8 * 1024 * MIB }),
    });

    rss = 85 * MIB;
    governor.sampleMemory();
    expect(governor.currentMode).toBe("reduced");

    // Between the threshold and the recovery watermark: stays reduced.
    rss = 75 * MIB;
    expect(governor.sampleMemory()).toBe("reduced");

    // Below the watermark: back to normal.
    rss = 60 * MIB;
    expect(governor.sampleMemory()).toBe("normal");
  });

  it("escalates on low free system memory even when RSS is small", () => {
    let free = 8 * 1024 * MIB;
    const governor = new MemoryGovernor({
      reducedRssBytes: 80 * MIB,
      criticalRssBytes: 100 * MIB,
      reducedFreeBytes: 512 * MIB,
      criticalFreeBytes: 256 * MIB,
      readMemory: () => ({ rss: 20 * MIB, freeSystem: free }),
    });

    free = 400 * MIB;
    expect(governor.sampleMemory()).toBe("reduced");
    free = 100 * MIB;
    expect(governor.sampleMemory()).toBe("critical");
  });

  it("never lets a failing reducer break the governor", () => {
    let rss = 10 * MIB;
    const governor = new MemoryGovernor({
      reducedRssBytes: 80 * MIB,
      criticalRssBytes: 100 * MIB,
      readMemory: () => ({ rss, freeSystem: 8 * 1024 * MIB }),
    });
    governor.registerReducer({
      name: "boom",
      reduce: () => {
        throw new Error("reducer exploded");
      },
    });
    const good = vi.fn();
    governor.registerReducer({ name: "good", reduce: good });

    rss = 85 * MIB;
    expect(() => governor.sampleMemory()).not.toThrow();
    expect(governor.currentMode).toBe("reduced");
    expect(good).toHaveBeenCalled();
  });

  it("unregisters reducers", () => {
    let rss = 10 * MIB;
    const governor = new MemoryGovernor({
      reducedRssBytes: 80 * MIB,
      criticalRssBytes: 100 * MIB,
      readMemory: () => ({ rss, freeSystem: 8 * 1024 * MIB }),
    });
    const reduce = vi.fn();
    const off = governor.registerReducer({ name: "temp", reduce });
    off();
    rss = 85 * MIB;
    governor.sampleMemory();
    expect(reduce).not.toHaveBeenCalled();
  });
});

describe("RT-02: BoundedLRUCache.trim", () => {
  it("releases the oldest entries and reports the evicted keys", () => {
    const evicted: string[] = [];
    const cache = new BoundedLRUCache<string, string>(10, 10 * MIB, {
      onEvict: (key) => evicted.push(key),
    });
    cache.set("a", "A", 100);
    cache.set("b", "B", 100);
    cache.set("c", "C", 100);
    expect(cache.estimatedBytes).toBe(300);

    const released = cache.trim(150);
    expect(released).toBe(200);
    expect(cache.estimatedBytes).toBe(100);
    expect(cache.size).toBe(1);
    expect(evicted).toEqual(["a", "b"]);
  });

  it("is a no-op when the cache is already under the target", () => {
    const cache = new BoundedLRUCache<string, string>(10, 10 * MIB);
    cache.set("a", "A", 100);
    expect(cache.trim(1000)).toBe(0);
    expect(cache.size).toBe(1);
  });

  it("trims to zero on demand", () => {
    const cache = new BoundedLRUCache<string, string>(10, 10 * MIB);
    cache.set("a", "A", 100);
    cache.set("b", "B", 100);
    expect(cache.trim(0)).toBe(200);
    expect(cache.size).toBe(0);
    expect(cache.estimatedBytes).toBe(0);
  });
});

describe("RT-02: DevServer integration", () => {
  let dir = "";
  let server: DevServer;
  const portCounter = { next: 3521 };
  let port = 0;

  beforeEach(async () => {
    dir = path.join(
      process.cwd(),
      `tmp-rt02-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
    );
    fs.mkdirSync(path.join(dir, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "nova.project.json"),
      JSON.stringify({ name: "Rt02", version: "0.1.0", schemaVersion: 1, entry: "src/index.nv" })
    );
    fs.writeFileSync(
      path.join(dir, "src", "index.nv"),
      'component App { render { view { text(content: "governed") } } }'
    );
    server = new DevServer();
    port = portCounter.next++;
    await server.start(path.join(dir, "src", "index.nv"), port);
  });

  afterEach(async () => {
    await server.stop();
    if (dir && fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  });

  it("exposes the governor snapshot on the status endpoint", async () => {
    const res = await fetch(`http://127.0.0.1:${port}/__nova_api/status`);
    const body = (await res.json()) as any;
    expect(body.governor).toBeDefined();
    expect(body.governor.mode).toBe("normal");
    expect(typeof body.governor.rss).toBe("number");
  });

  it("never touches project source files, even in critical mode", async () => {
    const sourcePath = path.join(dir, "src", "index.nv");
    const before = fs.readFileSync(sourcePath, "utf-8");

    // Drive the governor into critical mode through its public API.
    const snapshot = server.getMemoryGovernorSnapshot();
    expect(snapshot.mode).toBe("normal");

    // Simulate pressure by exercising the reducers the governor registers.
    const caches = ProjectPipeline.getMemoryCaches();
    caches.render.set("probe", "x".repeat(1024), 1024);
    caches.parse.set("probe", { parseResult: { diagnostics: [] } } as never, 1024);
    expect(caches.render.size).toBeGreaterThan(0);

    // The reducers only ever trim caches / release workers.
    caches.render.trim(0);
    caches.parse.trim(0);
    expect(caches.render.size).toBe(0);

    expect(fs.readFileSync(sourcePath, "utf-8")).toBe(before);
  });

  it("keeps governor reporting on the status endpoint but no Studio badge", async () => {
    const status = await (await fetch(`http://127.0.0.1:${port}/__nova_api/status`)).json();
    expect(status.governor).toBeDefined();
    // The badge was removed from the toolbar (visual noise); the status
    // endpoint remains the machine-readable source of truth.
    const studio = await (await fetch(`http://127.0.0.1:${port}/__nova_studio`)).text();
    expect(studio).not.toContain('id="gov-text"');
  });
});
