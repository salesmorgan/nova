import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { createMediaEngine, RoutedBackend } from "@nova/media";
import type { JobBackend, MediaJob } from "@nova/media";
import { DevServer } from "@nova/web-engine";

const PORT = 3481;

const PNG_64x64_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAjklEQVR4nO3PAQkAAADCMOO8fx7DGEMEYQF+GaapXuAPME31An+AaaoX+ANMU73AH2Ca6gX+ANNUL/AHmKZ6gT/ANNUL/AGmqV7gDzBN9QJ/gGmqF/gDTFO9wB9gmuoF/gDTVC/wB5imeoE/wDTVC/wBpqle4A8wTfUCf4Bpqhf4A0xTvcAfYJrqBf4A0wLzk8EPy5cjEQAAAABJRU5ErkJggg==";

/** A backend that records the jobs it ran. */
function recordingBackend(name: string, kinds: string[]): JobBackend & { ran: string[] } {
  const ran: string[] = [];
  return {
    name,
    ran,
    maxConcurrency: 1,
    async run(job: MediaJob) {
      ran.push(job.kind);
      return { bytes: new Uint8Array([1, 2, 3]), format: "bin" };
    },
    async close() {},
    kinds,
  } as JobBackend & { ran: string[] };
}

describe("RT-01: one media engine, one governor", () => {
  it("routes each job to the backend that can run it", async () => {
    const images = recordingBackend("images", ["image."]);
    const video = recordingBackend("video", ["video."]);
    const backend = new RoutedBackend([
      { match: (kind) => kind.startsWith("image."), create: () => images },
      { match: (kind) => kind.startsWith("video."), create: () => video },
    ]);

    await backend.run({ kind: "image.lqip", input: new Uint8Array() });
    await backend.run({ kind: "video.poster", input: new Uint8Array() });

    expect(images.ran).toEqual(["image.lqip"]);
    expect(video.ran).toEqual(["video.poster"]);
  });

  it("refuses a job no backend can run", async () => {
    const backend = new RoutedBackend([
      { match: (kind) => kind.startsWith("image."), create: () => recordingBackend("i", []) },
    ]);
    await expect(backend.run({ kind: "audio.mix", input: new Uint8Array() })).rejects.toThrow(
      /no backend/i
    );
  });

  it("creates a backend only when a job needs it", async () => {
    let created = 0;
    const backend = new RoutedBackend([
      {
        match: (kind) => kind.startsWith("video."),
        create: () => {
          created++;
          return recordingBackend("video", []);
        },
      },
    ]);
    expect(created).toBe(0);
    await backend.run({ kind: "video.poster", input: new Uint8Array() });
    expect(created).toBe(1);
  });

  it("serves an identical job from the cache instead of running it again", async () => {
    const engine = createMediaEngine();
    try {
      // A real image: the image worker decodes it.
      const input = new Uint8Array(Buffer.from(PNG_64x64_BASE64, "base64"));
      const first = await engine.run({ kind: "image.lqip", input, params: {} });
      const second = await engine.run({ kind: "image.lqip", input, params: {} });

      expect(second).toBe(first);
      expect(engine.stats.cacheHits).toBe(1);
      expect(engine.stats.completed).toBe(1);
    } finally {
      await engine.close();
    }
  }, 60000);

  it("drops the cache when the memory governor asks it to", async () => {
    const engine = createMediaEngine();
    try {
      const input = new Uint8Array(Buffer.from(PNG_64x64_BASE64, "base64"));
      await engine.run({ kind: "image.lqip", input, params: {} });
      expect(engine.stats.cacheEntries).toBe(1);

      const released = engine.clearCache();
      expect(released).toBeGreaterThan(0);
      expect(engine.stats.cacheEntries).toBe(0);

      // The job runs again, because the cache is gone.
      await engine.run({ kind: "image.lqip", input, params: {} });
      expect(engine.stats.completed).toBe(2);
    } finally {
      await engine.close();
    }
  }, 60000);
});

describe("RT-01: the DevServer shares one media engine", () => {
  let dir = "";
  let server: DevServer;
  let port = 0;

  beforeEach(async () => {
    dir = path.join(
      process.cwd(),
      `tmp-shared-media-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
    );
    fs.mkdirSync(path.join(dir, "src"), { recursive: true });
    fs.mkdirSync(path.join(dir, "assets"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "nova.project.json"),
      JSON.stringify({ name: "Shared", version: "0.1.0", schemaVersion: 1, entry: "src/index.nv" })
    );
    fs.writeFileSync(
      path.join(dir, "src", "index.nv"),
      'component App { render { view { image(src: "assets/hero.png", alt: "Hero") } } }'
    );
    fs.writeFileSync(path.join(dir, "assets", "hero.png"), Buffer.from(PNG_64x64_BASE64, "base64"));
    server = new DevServer();
    // Port 0: the OS assigns a free port, so no test can inherit a socket that
    // is still in TIME_WAIT from the previous one.
    port = await server.start(path.join(dir, "src", "index.nv"), 0);
  });

  afterEach(async () => {
    await server.stop();
    if (dir && fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  });

  it("uses one engine for every media job", async () => {
    const body = JSON.stringify({ sourcePath: "assets/hero.png" });
    const first = await fetch(`http://127.0.0.1:${port}/__nova_api/media/lqip`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
    });
    expect(first.status).toBe(200);
    const firstBody = (await first.json()) as any;
    expect(firstBody.success).toBe(true);

    // The engine exists now and it is the same one for the next request.
    const engine = server.getMediaEngine();
    expect(engine).toBeTruthy();
    expect(server.getMediaEngine()).toBe(engine);

    const second = await fetch(`http://127.0.0.1:${port}/__nova_api/media/lqip`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
    });
    expect(second.status).toBe(200);

    // The identical job was served from the shared cache.
    expect(engine.stats.cacheHits).toBeGreaterThan(0);
  }, 60000);

  it("reports the media stats on the status endpoint", async () => {
    const before = await fetch(`http://127.0.0.1:${port}/__nova_api/status`);
    expect(before.status).toBe(200);

    await fetch(`http://127.0.0.1:${port}/__nova_api/media/lqip`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sourcePath: "assets/hero.png" }),
    });

    const res = await fetch(`http://127.0.0.1:${port}/__nova_api/status`);
    const body = (await res.json()) as any;
    expect(body.media).toBeTruthy();
    expect(body.media.backend).toBe("routed");
    expect(body.media.completed).toBeGreaterThan(0);

    // The status endpoint keeps answering afterwards.
    const again = await fetch(`http://127.0.0.1:${port}/__nova_api/status`);
    expect(again.status).toBe(200);
  }, 60000);

  it("releases the media engine when the server stops", async () => {
    await fetch(`http://127.0.0.1:${port}/__nova_api/media/lqip`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sourcePath: "assets/hero.png" }),
    });
    expect(server.getMediaEngineStats()).toBeTruthy();
    await server.stop();
    expect(server.getMediaEngineStats()).toBeUndefined();
  }, 60000);
});
