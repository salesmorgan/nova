import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { DevServer, AssetIndexScheduler } from "@nova/web-engine";
import { createImageEngine, findMissingImageCodecs, MediaCodecsUnavailableError } from "@nova/media";

const WORKER_SCRIPT = path.resolve("packages/web-engine/dist/assets.worker.js");
const workerAvailable = fs.existsSync(WORKER_SCRIPT);

function tmpProject(assetCount = 3): string {
  const dir = path.join(
    process.cwd(),
    `tmp-assets-sched-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
  );
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.mkdirSync(path.join(dir, "assets"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "nova.project.json"),
    JSON.stringify({ name: "Sched", version: "0.1.0", schemaVersion: 1, entry: "src/index.nv" })
  );
  fs.writeFileSync(
    path.join(dir, "src", "index.nv"),
    'component App { render { view { image(src: "assets/a0.png") } } }'
  );
  for (let i = 0; i < assetCount; i++) {
    fs.writeFileSync(path.join(dir, "assets", `a${i}.png`), Buffer.alloc(1024, i + 1));
  }
  return dir;
}

describe("RT-01 Phase C: asset index scheduler", () => {
  let dir = "";
  beforeEach(() => {
    dir = tmpProject();
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("indexes the assets and caches the result", async () => {
    const scheduler = new AssetIndexScheduler({ inline: true });
    const first = await scheduler.getIndex(dir);
    expect(first.index.assets.length).toBe(3);
    expect(first.stale).toBe(false);
    expect(first.refreshing).toBe(false);
    await scheduler.dispose();
  });

  it("serves a stale index immediately and refreshes in the background", async () => {
    const scheduler = new AssetIndexScheduler({ inline: true, maxAgeMs: 0 });
    await scheduler.getIndex(dir);
    // Add an asset, then request again: the stale index is served at once and a
    // refresh is started.
    fs.writeFileSync(path.join(dir, "assets", "extra.png"), Buffer.alloc(16, 9));
    const second = await scheduler.getIndex(dir);
    expect(second.stale).toBe(true);
    expect(second.refreshing).toBe(true);
    // Give the background refresh a moment.
    await new Promise((r) => setTimeout(r, 200));
    const third = await scheduler.getIndex(dir);
    expect(third.index.assets.length).toBe(4);
    await scheduler.dispose();
  });

  it("drops the cached index when invalidated", async () => {
    const scheduler = new AssetIndexScheduler({ inline: true });
    await scheduler.getIndex(dir);
    fs.writeFileSync(path.join(dir, "assets", "extra.png"), Buffer.alloc(16, 9));
    scheduler.invalidate(dir);
    const after = await scheduler.getIndex(dir);
    expect(after.index.assets.length).toBe(4);
    await scheduler.dispose();
  });
});

const describeWorker = workerAvailable ? describe : describe.skip;

describeWorker("RT-01 Phase C: asset index in a worker", () => {
  let dir = "";
  beforeEach(() => {
    dir = tmpProject(4);
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("produces the same index as an in-process scan", async () => {
    const worker = new AssetIndexScheduler({ workerScript: WORKER_SCRIPT });
    const inline = new AssetIndexScheduler({ inline: true });
    const viaWorker = await worker.getIndex(dir);
    const viaInline = await inline.getIndex(dir);
    expect(viaWorker.index.assets.map((a) => a.path).sort()).toEqual(
      viaInline.index.assets.map((a) => a.path).sort()
    );
    expect(viaWorker.index.assets.length).toBe(4);
    await worker.dispose();
    await inline.dispose();
  });
});

describe("MED-01: codec detection", () => {
  it("reports the installed codecs as resolvable", () => {
    expect(findMissingImageCodecs()).toEqual([]);
  });

  it("throws a clear, actionable error when a codec is missing", () => {
    // A worker script that does not exist is reported as a missing codec with
    // an actionable message rather than a raw module error.
    let thrown: unknown;
    try {
      createImageEngine({ workerScript: path.join(process.cwd(), "no-such-worker.js") });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(MediaCodecsUnavailableError);
    expect((thrown as Error).message).toMatch(/not installed/);
  });
});

describe("RT-01 Phase C: DevServer asset endpoint", () => {
  let dir = "";
  let server: DevServer;
  const portCounter = { next: 3581 };
  let port = 0;

  beforeEach(async () => {
    dir = tmpProject(3);
    server = new DevServer();
    port = portCounter.next++;
    await server.start(path.join(dir, "src", "index.nv"), port);
  });

  afterEach(async () => {
    await server.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("serves the asset index with the stale/refreshing flags", async () => {
    const res = await fetch(`http://127.0.0.1:${port}/__nova_api/assets`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.success).toBe(true);
    expect(body.count).toBe(3);
    expect(typeof body.stale).toBe("boolean");
    expect(typeof body.refreshing).toBe("boolean");
    expect(body.assets.length).toBe(3);
  });

  it("reflects a new asset after the index is invalidated by an import", async () => {
    const before = await (await fetch(`http://127.0.0.1:${port}/__nova_api/assets`)).json();
    expect(before.count).toBe(3);

    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAjklEQVR4nO3PAQkAAADCMOO8fx7DGEMEYQF+GaapXuAPME31An+AaaoX+ANMU73AH2Ca6gX+ANNUL/AHmKZ6gT/ANNUL/AGmqV7gDzBN9QJ/gGmqF/gDTFO9wB9gmuoF/gDTVC/wB5imeoE/wDTVC/wBpqle4A8wTfUCf4Bpqhf4A0xTvcAfYJrqBf4A0wLzk8EPy5cjEQAAAABJRU5ErkJggg==",
      "base64"
    );
    const imported = await fetch(`http://127.0.0.1:${port}/__nova_api/assets/import`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "new.png", dataBase64: png.toString("base64") }),
    });
    expect(imported.status).toBe(200);

    const after = await (await fetch(`http://127.0.0.1:${port}/__nova_api/assets`)).json();
    expect(after.count).toBe(4);
  });
});
