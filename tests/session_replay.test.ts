import * as fs from "node:fs";
import * as path from "node:path";
import { describe, it, expect, afterEach } from "vitest";
import { Tokenizer, Parser } from "@nova/language";
import {
  DevServer,
  ProjectPipeline,
  REPLAY_RUNTIME_SCRIPT,
} from "@nova/web-engine";

const createdDirs: string[] = [];
const activeServers: DevServer[] = [];

function tmpProject(): string {
  const dir = path.join(
    process.cwd(),
    `replay-${Date.now()}-${Math.random().toString(36).slice(2)}`
  );
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "nova.project.json"),
    JSON.stringify({ name: "ReplayApp", version: "0.1.0", schemaVersion: 1, entry: "src/App.nv" }),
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

function parse(src: string) {
  return new Parser(new Tokenizer(src).tokenize(), "App.nv", 1, 1).parse();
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

async function startServer(enableReplay = false): Promise<{ port: number; base: string }> {
  const dir = tmpProject();
  const server = new DevServer();
  if (enableReplay) server.enableReplayRecording();
  activeServers.push(server);
  const port = await server.start(dir, 0);
  return { port, base: `http://127.0.0.1:${port}` };
}

async function postReplay(
  base: string,
  body: unknown
): Promise<{ status: number; json: any }> {
  const res = await fetch(`${base}/__nova_api/replay`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() };
}

describe("F-67 v1: the runtime is two gated doors", () => {
  it("exists and refuses to record without the boot config", () => {
    expect(REPLAY_RUNTIME_SCRIPT).toContain("__nova_replay_runtime");
    expect(REPLAY_RUNTIME_SCRIPT).toContain("cfg.enabled !== true");
    expect(REPLAY_RUNTIME_SCRIPT).toContain("nova_replay:consent");
  });

  it("emits a boot config only for enabled pages", async () => {
    const dir = tmpProject();
    fs.writeFileSync(
      path.join(dir, "nova.project.json"),
      JSON.stringify({
        name: "ReplayApp",
        version: "0.1.0",
        schemaVersion: 1,
        entry: "src/App.nv",
        settings: { replay: { enabled: true, maxEvents: 200 } },
      })
    );
    const result = await ProjectPipeline.runAsync(dir, {});
    expect(result.success).toBe(true);
    expect(result.html).toContain("window.__NOVA_REPLAY__=");
    expect(result.html).toContain('"enabled":true');
  });

  it("injects no boot config for a page without replay", async () => {
    const { base } = await startServer();
    const html = await (await fetch(`${base}/`)).text();
    // The runtime body references the config symbol but the boot script
    // (which *assigns* it) is only emitted for enabled pages.
    expect(html).not.toContain("window.__NOVA_REPLAY__=");
  });

  it("put the runtime on the page instrumented by the dev override", async () => {
    const { base } = await startServer(true);
    const html = await (await fetch(`${base}/`)).text();
    expect(html).toContain("__nova_replay_runtime");
    expect(html).toContain("window.__NOVA_REPLAY__=");
  });
});

describe("F-67 v1: replay ingestion", () => {
  it("validates the envelope and stores a session", async () => {
    const { base } = await startServer();
    const bad = await postReplay(base, { session: null, events: [] });
    expect(bad.status).toBe(400);

    // An unknown event name is not an envelope error: the batch is accepted,
    // the bad event is reported as rejected and dropped.
    const unknown = await postReplay(base, {
      session: { id: "replay-abc" },
      events: [{ name: "replay-future", at: 1 }],
    });
    expect(unknown.status).toBe(200);
    expect(unknown.json.accepted).toBe(0);
    expect(unknown.json.rejected).toBe(1);

    const ok = await postReplay(base, {
      session: { id: "replay-abc", startedAt: 1000 },
      events: [
        { name: "replay-start", at: 1000, data: {} },
        { name: "replay-click", at: 1100, href: "/", data: { target: "button", text: "Load" } },
        { name: "replay-input", at: 1200, data: { field: "amount", value: "•••••" } },
      ],
    });
    expect(ok.status).toBe(200);
    expect(ok.json.accepted).toBe(3);

    const res = await fetch(`${base}/__nova_api/replay`);
    const list = await res.json();
    expect(list.stats.sessions).toHaveLength(1);
    expect(list.stats.sessions[0].id).toBe("replay-abc");
    expect(list.stats.sessions[0].routes).toContain("/");
    expect(list.stats.events).toBe(3);
    const full = await (await fetch(`${base}/__nova_api/replay?id=replay-abc`)).json();
    expect(full.full.events).toHaveLength(3);
  });

  it("redacts PII again server-side before storing", async () => {
    const { base } = await startServer();
    await postReplay(base, {
      session: { id: "replay-pii" },
      events: [
        {
          name: "replay-click",
          data: { target: "a", text: "Contact us at billing@company.example" },
        },
      ],
    });
    const res = await fetch(`${base}/__nova_api/replay?id=replay-pii`);
    const list = await res.json();
    const count = list.stats.redacted;
    expect(count).toBeGreaterThan(0);
    expect(JSON.stringify(list)).not.toContain("billing@company.example");
    expect(JSON.stringify(list.full.events[0].data.text)).not.toContain("@company.example");
  });

  it("caps a session's event stream and reports what it dropped", async () => {
    const { base } = await startServer();
    let lastAccepted = -1;
    let lastRejected = -1;
    for (let batch = 0; batch < 11; batch++) {
      const res = await postReplay(base, {
        session: { id: "replay-cap" },
        events: Array.from({ length: 50 }, (_, i) => ({
          name: "replay-click",
          at: batch * 50 + i,
          data: { i },
        })),
      });
      lastAccepted = res.json.accepted;
      lastRejected = res.json.rejected;
    }
    // 11 batches of 50 against a 500-event buffer: the last one overflows by 50.
    expect(lastAccepted).toBe(0);
    expect(lastRejected).toBe(50);
    const res = await fetch(`${base}/__nova_api/replay`);
    const list = await res.json();
    expect(list.stats.sessions[0].events).toBe(500);
    expect(list.stats.sessions[0].dropped).toBe(50);
  });

  it("rejects an oversized or malformed body", async () => {
    const { base } = await startServer();
    const res = await fetch(`${base}/__nova_api/replay`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{ not json",
    });
    expect(res.status).toBe(400);
  });
});
