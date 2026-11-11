import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { DevServer } from "@nova/web-engine";
import * as eventsourceModule from "eventsource";
const EventSource: any = (eventsourceModule as any).EventSource || (eventsourceModule as any).default || eventsourceModule;

let openEventSources: EventSource[] = [];

let dir = "";
let server: DevServer;
let port = 0;

beforeEach(async () => {
  dir = path.join(
    process.cwd(),
    `tmp-plugin-hot-reload-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
  );
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.mkdirSync(path.join(dir, "assets"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "nova.project.json"),
    JSON.stringify({ name: "PluginHotReload", version: "0.1.0", schemaVersion: 1, entry: "src/index.nv" })
  );
  fs.writeFileSync(path.join(dir, "src", "index.nv"), 'component App { render { view { text(content: "hi") } } }');
  server = new DevServer();
  port = await server.start(path.join(dir, "src", "index.nv"), 0);
});

afterEach(async () => {
  for (const es of openEventSources) {
    try {
      es.close();
    } catch {}
  }
  openEventSources = [];
  await server.stop();
  if (dir && fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
});

/** Collect hot-reload messages until `predicate` matches (or the deadline). */
async function waitFor(messages: any[], predicate: (m: any) => boolean, ms = 2500): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (messages.some(predicate)) return;
    await new Promise((r) => setTimeout(r, 50));
  }
}

describe("SSE /__nova_api/plugin/hot-reload", () => {
  it("streams asset imports and removes as plugin hot-reload events", async () => {
    const es = new EventSource(`http://127.0.0.1:${port}/__nova_api/plugin/hot-reload`);
    openEventSources.push(es);

    const messages: any[] = [];
    const importReply = fetch(`http://127.0.0.1:${port}/__nova_api/assets/import`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "pixel.png", dataBase64: Buffer.from("png-bytes").toString("base64") }),
    });

    // The import may land before the SSE consumer is attached; register the
    // collector immediately and wait for the event.
    es.onmessage = (ev: MessageEvent) => {
      messages.push(JSON.parse(ev.data));
    };

    const importRes = await importReply;
    expect(importRes.status).toBe(200);
    const imported = (await importRes.json()) as any;
    await waitFor(messages, (m) => m.type === "plugin-hot-reload" && m.action === "import");

    const event = messages.find((m) => m.type === "plugin-hot-reload" && m.action === "import");
    expect(event).toBeDefined();
    expect(event.pluginId).toBe("assets");
    expect(event.path).toBe(imported.asset.path);

    // Now remove it.
    const removeRes = await fetch(`http://127.0.0.1:${port}/__nova_api/assets/remove`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: "assets/pixel.png" }),
    });
    expect(removeRes.status).toBe(200);
    await waitFor(messages, (m) => m.type === "plugin-hot-reload" && m.action === "remove");

    const removeEvent = messages.find((m) => m.type === "plugin-hot-reload" && m.action === "remove");
    expect(removeEvent).toBeDefined();
    expect(removeEvent.path).toBe("assets/pixel.png");
  });

  it("does not emit a hot-reload event for a failed import", async () => {
    const es = new EventSource(`http://127.0.0.1:${port}/__nova_api/plugin/hot-reload`);
    openEventSources.push(es);
    const messages: any[] = [];
    es.onmessage = (ev: MessageEvent) => {
      messages.push(JSON.parse(ev.data));
    };

    const res = await fetch(`http://127.0.0.1:${port}/__nova_api/assets/import`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ dataBase64: "aGk=" }),
    });
    expect(res.status).toBe(400);
    await new Promise((r) => setTimeout(r, 400));
    expect(messages.some((m) => m.type === "plugin-hot-reload")).toBe(false);
  });
});
