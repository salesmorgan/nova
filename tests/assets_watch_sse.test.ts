import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { DevServer } from "@nova/web-engine";
import * as eventsourceModule from "eventsource";
const EventSource: any = (eventsourceModule as any).EventSource || (eventsourceModule as any).default || eventsourceModule;

let openEventSources: EventSource[] = [];

afterEach(() => {
  for (const es of openEventSources) {
    try { es.close(); } catch {}
  }
  openEventSources = [];
});

// Each test gets its own port to avoid undici keep-alive pool conflicts
const portCounter = { next: 3495 };
let port = 0;

function tmpDir(prefix: string): string {
  const dir = path.join(
    process.cwd(),
    `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
  );
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

let dir = "";
let server: DevServer;

beforeEach(async () => {
  dir = tmpDir("assets-sse");
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.mkdirSync(path.join(dir, "assets"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "nova.project.json"),
    JSON.stringify({ name: "AssetsSSE", version: "0.1.0", schemaVersion: 1, entry: "src/index.nv" })
  );
  fs.writeFileSync(path.join(dir, "src", "index.nv"), 'component App { render { view { text(content: "hi") } } }');
  server = new DevServer();
  port = portCounter.next++;
  await server.start(path.join(dir, "src", "index.nv"), port);
});

afterEach(async () => {
  await server.stop();
  if (dir && fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("SSE /__nova_api/assets/watch", () => {
  it("sends initial index then changes on file add", async () => {
    const es = new EventSource(`http://127.0.0.1:${port}/__nova_api/assets/watch`);
    openEventSources.push(es);
    const messages: any[] = [];
    let initialReceived = false;

    es.onmessage = (ev: MessageEvent) => {
      const msg = JSON.parse(ev.data);
      messages.push(msg);
      if (msg.type === "initial") initialReceived = true;
    };

    await new Promise((r) => setTimeout(r, 500));
    expect(initialReceived).toBe(true);
    const initial = messages.find((m) => m.type === "initial");
    expect(initial?.count).toBe(0);

    // Add a file
    fs.writeFileSync(path.join(dir, "assets", "test.png"), Buffer.from("test"));
    await new Promise((r) => setTimeout(r, 800));

    const change = messages.find((m) => m.type === "change");
    expect(change).toBeDefined();
    expect(change.count).toBe(1);
    expect(change.assets[0].path).toBe("assets/test.png");

    es.close();
  });

  it("sends change on file modification", async () => {
    fs.writeFileSync(path.join(dir, "assets", "mod.png"), Buffer.from("v1"));
    const es = new EventSource(`http://127.0.0.1:${port}/__nova_api/assets/watch`);
    openEventSources.push(es);
    const messages: any[] = [];

    es.onmessage = (ev: MessageEvent) => {
      const msg = JSON.parse(ev.data);
      messages.push(msg);
    };

    await new Promise((r) => setTimeout(r, 500));
    expect(messages.some((m) => m.type === "initial")).toBe(true);

    fs.writeFileSync(path.join(dir, "assets", "mod.png"), Buffer.from("v2"));
    await new Promise((r) => setTimeout(r, 800));

    const change = messages.find((m) => m.type === "change" && m.assets[0]?.size === 2);
    expect(change).toBeDefined();
    expect(change.assets[0].size).toBe(2);

    es.close();
  });

  it("sends change on file deletion", async () => {
    fs.writeFileSync(path.join(dir, "assets", "del.png"), Buffer.from("delete me"));
    const es = new EventSource(`http://127.0.0.1:${port}/__nova_api/assets/watch`);
    openEventSources.push(es);
    const messages: any[] = [];

    es.onerror = (err: any) => {
      console.error("ES error in deletion test:", err);
    };
    es.onmessage = (ev: MessageEvent) => {
      const msg = JSON.parse(ev.data);
      messages.push(msg);
    };

    // Wait up to 3000ms for initial event
    for (let i = 0; i < 30 && !messages.some((m) => m.type === "initial"); i++) {
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(messages.some((m) => m.type === "initial")).toBe(true);
    expect(messages.find((m) => m.type === "initial")?.count).toBe(1);

    fs.rmSync(path.join(dir, "assets", "del.png"));
    await new Promise((r) => setTimeout(r, 1200));

    const change = messages.find((m) => m.type === "change" && m.count === 0);
    expect(change).toBeDefined();
    expect(change.count).toBe(0);

    es.close();
  });

  it("handles multiple rapid changes with debouncing", async () => {
    const es = new EventSource(`http://127.0.0.1:${port}/__nova_api/assets/watch`);
    openEventSources.push(es);
    const messages: any[] = [];

    es.onmessage = (ev: MessageEvent) => {
      const msg = JSON.parse(ev.data);
      messages.push(msg);
    };

    await new Promise((r) => setTimeout(r, 500));
    const initial = messages.find((m) => m.type === "initial");
    expect(initial?.count).toBe(0);

    // Rapid add multiple files
    fs.writeFileSync(path.join(dir, "assets", "r1.png"), Buffer.from("1"));
    fs.writeFileSync(path.join(dir, "assets", "r2.png"), Buffer.from("2"));
    fs.writeFileSync(path.join(dir, "assets", "r3.png"), Buffer.from("3"));
    await new Promise((r) => setTimeout(r, 1000));

    const changes = messages.filter((m) => m.type === "change");
    expect(changes.length).toBeGreaterThanOrEqual(1);
    const lastChange = changes[changes.length - 1];
    expect(lastChange.count).toBe(3);

    es.close();
  });
});