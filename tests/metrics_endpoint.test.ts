import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { DevServer } from "@nova/web-engine";
import { ServerMetricNames } from "@nova/metrics";

let dir = "";
let server: DevServer;
let port = 0;

beforeEach(async () => {
  dir = path.join(process.cwd(), `tmp-metrics-api-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "nova.project.json"),
    JSON.stringify({ name: "MetricsApi", version: "0.1.0", schemaVersion: 1, entry: "src/index.nv" })
  );
  fs.writeFileSync(path.join(dir, "src", "index.nv"), 'component App { render { view { text(content: "hi") } } }');
  server = new DevServer();
  port = await server.start(path.join(dir, "src", "index.nv"), 0);
});

afterEach(async () => {
  await server.stop();
  if (dir && fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("GET /__nova_api/metrics (F-66)", () => {
  it("serves the observability payload plus the named metric entries", async () => {
    const res = await fetch(`http://127.0.0.1:${port}/__nova_api/metrics`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;

    expect(typeof body.version).toBe("number");
    expect(body.observability.uptimeSeconds).toBeGreaterThanOrEqual(0);
    expect(typeof body.memory.underBudget).toBe("boolean");

    // The named entries from @nova/metrics.
    expect(Array.isArray(body.metrics.entries)).toBe(true);
    const byName = new Map<string, any>(body.metrics.entries.map((e: any) => [e.name, e] as [string, any]));
    expect(byName.get(ServerMetricNames.uptime)).toBeDefined();
    expect(Number(byName.get(ServerMetricNames.uptime).value)).toBeGreaterThanOrEqual(0);
    expect(byName.get(ServerMetricNames.requests).value).toBeGreaterThanOrEqual(1);
    expect(byName.get(ServerMetricNames.pipelineMode)).toBeDefined();
    expect(byName.get(ServerMetricNames.diagnosticsCount)).toBeDefined();
  });

  it("serves the metric entries again with the request counters ticking", async () => {
    const first = (await (await fetch(`http://127.0.0.1:${port}/__nova_api/metrics`)).json()) as any;
    const second = (await (await fetch(`http://127.0.0.1:${port}/__nova_api/metrics`)).json()) as any;
    const firstOps = new Map<string, any>(first.metrics.entries.map((e: any) => [e.name, e] as [string, any]));
    const secondOps = new Map<string, any>(second.metrics.entries.map((e: any) => [e.name, e] as [string, any]));
    expect(
      Number(secondOps.get(ServerMetricNames.requests).value) -
        Number(firstOps.get(ServerMetricNames.requests).value)
    ).toBeGreaterThanOrEqual(1);
  });
});
