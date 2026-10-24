import * as fs from "node:fs";
import * as path from "node:path";
import { describe, it, expect, afterEach } from "vitest";
import { DevServer } from "@nova/web-engine";

const createdDirs: string[] = [];
const activeServers: DevServer[] = [];

function tmpProject(): string {
  const dir = path.join(
    process.cwd(),
    `observability-${Date.now()}-${Math.random().toString(36).slice(2)}`
  );
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "nova.project.json"),
    JSON.stringify({ name: "ObsApp", version: "0.1.0", schemaVersion: 1, entry: "src/App.nv" }),
    "utf-8"
  );
  fs.writeFileSync(
    path.join(dir, "src", "App.nv"),
    `component App { render { view(class: "root") { text(content: "Hello") } } }`,
    "utf-8"
  );
  createdDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const server of activeServers.splice(0)) {
    try {
      await server.stop();
    } catch {
      // ignore
    }
  }
  for (const dir of createdDirs.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

async function startServer(): Promise<{ server: DevServer; port: number; base: string }> {
  const dir = tmpProject();
  const server = new DevServer();
  activeServers.push(server);
  const port = await server.start(dir, 0);
  return { server, port, base: `http://127.0.0.1:${port}` };
}

describe("DevServer observability metrics (F-66)", () => {
  it("serves /__nova_api/metrics with uptime and zeroed counters", async () => {
    const { base } = await startServer();

    const res = await fetch(`${base}/__nova_api/metrics`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/json");
    const data = await res.json();

    expect(typeof data.version).toBe("number");
    expect(data.observability).toBeTruthy();
    expect(data.observability.uptimeSeconds).toBeGreaterThanOrEqual(0);
    expect(data.observability.sseRefreshes).toBe(0);
    expect(data.observability.errors).toBe(0);
    expect(data.observability.requests).toBeGreaterThanOrEqual(1);
    expect(Number(data.memory.rssMB)).toBeGreaterThan(0);
    expect(Number(data.memory.targetMB)).toBeGreaterThan(0);
    expect(typeof data.memory.underBudget).toBe("boolean");
  }, 30000);

  it("counts requests on /__nova_api/status", async () => {
    const { base } = await startServer();

    await fetch(`${base}/__nova_api/status`);
    await fetch(`${base}/__nova_api/status`);
    const data = await (await fetch(`${base}/__nova_api/status`)).json();

    expect(data.observability).toBeTruthy();
    expect(data.observability.requests).toBeGreaterThanOrEqual(3);
    expect(data.telemetry).toEqual({ events: 0, dropped: 0 });
  }, 30000);

  it("accepts allowlisted telemetry and reflects it in the counters", async () => {
    const { base } = await startServer();

    const post = await fetch(`${base}/__nova_api/telemetry`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        events: [{ name: "nova:state-changed", at: Date.now(), data: { key: "count" } }],
      }),
    });
    expect(post.status).toBe(200);
    const postBody = await post.json();
    expect(postBody.accepted).toBe(1);
    expect(postBody.rejected).toBe(0);

    const stored = await (await fetch(`${base}/__nova_api/telemetry`)).json();
    expect(stored.dropped).toBe(0);
    expect(stored.events.length).toBe(1);
    expect(stored.events[0].name).toBe("nova:state-changed");
    expect(stored.events[0].data.key).toBe("count");

    const data = await (await fetch(`${base}/__nova_api/status`)).json();
    expect(data.observability.apiOps).toBeGreaterThanOrEqual(1);
    expect(data.telemetry.events).toBe(1);
  }, 30000);

  it("rejects unknown event names with 4xx", async () => {
    const { base } = await startServer();

    const res = await fetch(`${base}/__nova_api/telemetry`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ events: [{ name: "nova:pwnt", at: 1, data: {} }] }),
    });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.success).toBe(false);
  }, 30000);

  it("rejects oversized batches and oversized bodies with 4xx", async () => {
    const { base } = await startServer();

    const many = { events: Array.from({ length: 51 }, (_, i) => ({ name: "nova:action", at: i, data: {} })) };
    const tooMany = await fetch(`${base}/__nova_api/telemetry`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(many),
    });
    expect(tooMany.status).toBe(413);

    const huge = JSON.stringify({
      events: [{ name: "nova:action", at: 1, data: { blob: "x".repeat(110 * 1024) } }],
    });
    const tooBig = await fetch(`${base}/__nova_api/telemetry`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: huge,
    });
    expect(tooBig.status).toBe(413);
  }, 30000);

  it("counts malformed bodies as server errors", async () => {
    const { base } = await startServer();

    const res = await fetch(`${base}/__nova_api/telemetry`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: '{" events": [',
    });
    expect(res.status).toBe(400);

    const data = await (await fetch(`${base}/__nova_api/status`)).json();
    expect(data.observability.errors).toBeGreaterThanOrEqual(1);
    expect(typeof data.observability.lastError).toBe("string");
    expect(data.observability.lastError.length).toBeLessThanOrEqual(120);
  }, 30000);
});
