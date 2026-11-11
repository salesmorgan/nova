import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { DevServer } from "@nova/web-engine";

/**
 * The port of the running server. It is 0 (the OS picks a free one) so a test
 * can never inherit a socket that is still in TIME_WAIT from the previous one.
 */
let PORT = 0;

function hasFfmpeg(): boolean {
  try {
    execFileSync("ffmpeg", ["-version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

let dir = "";
let server: DevServer;

function makeProject(): string {
  const root = path.join(
    process.cwd(),
    `tmp-media-api-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
  );
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.mkdirSync(path.join(root, "assets"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "nova.project.json"),
    JSON.stringify({ name: "MediaApi", version: "0.1.0", schemaVersion: 1, entry: "src/index.nv" }, null, 2)
  );
  fs.writeFileSync(
    path.join(root, "src", "index.nv"),
    `component App {\n  render {\n    view(class: "root") {\n      text(content: "assets/logo.svg")\n    }\n  }\n}\n`
  );
  fs.writeFileSync(path.join(root, "assets", "logo.svg"), "<svg></svg>");
  fs.writeFileSync(path.join(root, "assets", "orphan.png"), "unused-bytes");
  return root;
}

beforeEach(async () => {
  dir = makeProject();
  server = new DevServer();
  PORT = await server.start(path.join(dir, "src", "index.nv"), 0);
});

afterEach(async () => {
  await server.stop();
  if (dir && fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("Studio API: /__nova_api/assets", () => {
  it("returns the asset index with usage and duplicates", async () => {
    const res = await fetch(`http://127.0.0.1:${PORT}/__nova_api/assets`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.success).toBe(true);
    expect(body.count).toBe(2);

    const byPath = new Map<string, any>(body.assets.map((a: any) => [a.path, a] as [string, any]));
    expect(byPath.get("assets/logo.svg").used).toBe(true);
    expect(byPath.get("assets/logo.svg").kind).toBe("image");
    expect(byPath.get("assets/orphan.png").used).toBe(false);
    expect(body.unused).toEqual(["assets/orphan.png"]);
  });
});

describe("Studio API: /__nova_api/assets import & remove", () => {
  function post(pathname: string, payload: unknown): Promise<Response> {
    return fetch(`http://127.0.0.1:${PORT}${pathname}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  }

  it("imports an uploaded file into the assets directory", async () => {
    const res = await post("/__nova_api/assets/import", {
      name: "pixel.png",
      dataBase64: Buffer.from("hello-png-bytes").toString("base64"),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.success).toBe(true);
    expect(body.created).toBe(true);
    expect(body.asset.path).toBe("assets/pixel.png");
    expect(fs.existsSync(path.join(dir, body.asset.path))).toBe(true);
  });

  it("de-duplicates an identical re-import", async () => {
    const payload = { name: "pixel.png", dataBase64: Buffer.from("same-bytes").toString("base64") };
    await post("/__nova_api/assets/import", payload);
    const res = await post("/__nova_api/assets/import", payload);
    const body = (await res.json()) as any;
    expect(body.created).toBe(false);
    expect(body.asset.path).toBe("assets/pixel.png");
  });

  it("rejects an import without a name", async () => {
    const res = await post("/__nova_api/assets/import", { dataBase64: "aGk=" });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/name/);
  });

  it("refuses to remove a referenced asset (409)", async () => {
    const res = await post("/__nova_api/assets/remove", { path: "assets/logo.svg" });
    expect(res.status).toBe(409);
    const body = (await res.json()) as any;
    expect(body.success).toBe(false);
    expect(body.referencedBy).toContain("src/index.nv");
    expect(fs.existsSync(path.join(dir, "assets", "logo.svg"))).toBe(true);
  });

  it("removes a referenced asset when forced", async () => {
    const res = await post("/__nova_api/assets/remove", { path: "assets/logo.svg", force: true });
    expect(res.status).toBe(200);
    expect(fs.existsSync(path.join(dir, "assets", "logo.svg"))).toBe(false);
  });

  it("removes an unused asset", async () => {
    const res = await post("/__nova_api/assets/remove", { path: "assets/orphan.png" });
    expect(res.status).toBe(200);
    expect((await res.json()).removed).toBe(true);
  });

  it("returns 404 for a missing asset", async () => {
    const res = await post("/__nova_api/assets/remove", { path: "assets/nope.png" });
    expect(res.status).toBe(404);
  });
});

describe("Studio API: /__nova_api/media list & upload", () => {
  function post(pathname: string, payload: unknown): Promise<Response> {
    return fetch(`http://127.0.0.1:${PORT}${pathname}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  }

  it("lists media files from assets/media", async () => {
    const mediaDir = path.join(dir, "assets", "media");
    fs.mkdirSync(mediaDir, { recursive: true });
    fs.writeFileSync(path.join(mediaDir, "clip.mp4"), "0123456789");
    const res = await fetch(`http://127.0.0.1:${PORT}/__nova_api/media`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.success).toBe(true);
    expect(body.media).toEqual([{ name: "clip.mp4", size: 10, kind: "media" }]);
  });

  it("uploads a base64 file into assets/media", async () => {
    const res = await post("/__nova_api/media/upload", {
      name: "hello.txt",
      dataBase64: Buffer.from("media-bytes").toString("base64"),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.success).toBe(true);
    expect(body.name).toBe("hello.txt");
    expect(body.size).toBe(11);
    expect(fs.readFileSync(path.join(dir, "assets", "media", "hello.txt"), "utf8")).toBe("media-bytes");
  });

  it("rejects an upload without a name", async () => {
    const res = await post("/__nova_api/media/upload", { dataBase64: "aGk=" });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/name/);
  });

  it("rejects an upload without dataBase64", async () => {
    const res = await post("/__nova_api/media/upload", { name: "x.png" });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/dataBase64/);
  });
});

describe("Studio API: /__nova_api/media/extract-frame", () => {
  it("rejects a missing sourcePath", async () => {
    const res = await fetch(`http://127.0.0.1:${PORT}/__nova_api/media/extract-frame`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ timeSec: 0 }),
    });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/sourcePath/);
  });

  it("rejects an unknown source file", async () => {
    const res = await fetch(`http://127.0.0.1:${PORT}/__nova_api/media/extract-frame`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sourcePath: "assets/missing.mp4", timeSec: 0 }),
    });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/not found/);
  });

  const itFfmpeg = hasFfmpeg() ? it : it.skip;
  itFfmpeg("extracts a frame and stores it in the project assets", async () => {
    const clip = path.join(dir, "assets", "clip.mp4");
    execFileSync("ffmpeg", [
      "-y", "-hide_banner", "-loglevel", "error",
      "-f", "lavfi", "-i", "testsrc=size=64x48:rate=10", "-t", "1",
      "-pix_fmt", "yuv420p", clip,
    ]);

    const res = await fetch(`http://127.0.0.1:${PORT}/__nova_api/media/extract-frame`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sourcePath: "assets/clip.mp4", timeSec: 0.4 }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.success).toBe(true);
    expect(body.asset.path).toBe("assets/media/clip-frame-0_4s.jpg");
    const stored = fs.readFileSync(path.join(dir, body.asset.path));
    expect(stored[0]).toBe(0xff);
    expect(stored[1]).toBe(0xd8);
  });
});

const describeMediaOps = hasFfmpeg() ? describe : describe.skip;

describeMediaOps("Studio API: trim / crop / convert", () => {
  function ensureClip(): void {
    const clip = path.join(dir, "assets", "clip.mp4");
    if (!fs.existsSync(clip)) {
      execFileSync("ffmpeg", [
        "-y", "-hide_banner", "-loglevel", "error",
        "-f", "lavfi", "-i", "testsrc=size=64x48:rate=10", "-t", "1",
        "-pix_fmt", "yuv420p", clip,
      ]);
    }
  }

  function post(pathname: string, payload: unknown): Promise<Response> {
    return fetch(`http://127.0.0.1:${PORT}${pathname}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  }

  it(
    "trims a clip into the assets dir",
    async () => {
      ensureClip();
      const res = await post("/__nova_api/media/trim", {
        sourcePath: "assets/clip.mp4",
        startSec: 0.1,
        durationSec: 0.5,
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as any;
      expect(body.success).toBe(true);
      expect(body.asset.path).toBe("assets/media/clip-trim.mp4");
      const bytes = fs.readFileSync(path.join(dir, body.asset.path));
      expect(Buffer.from(bytes.subarray(4, 8)).toString("ascii")).toBe("ftyp");
    },
    30000
  );

  it(
    "crops a clip",
    async () => {
      ensureClip();
      const res = await post("/__nova_api/media/crop", {
        sourcePath: "assets/clip.mp4",
        crop: { x: 0, y: 0, w: 32, h: 24 },
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as any;
      expect(body.asset.path).toBe("assets/media/clip-crop.mp4");
      expect(fs.existsSync(path.join(dir, body.asset.path))).toBe(true);
    },
    30000
  );

  it(
    "converts to webm",
    async () => {
      ensureClip();
      const res = await post("/__nova_api/media/convert", {
        sourcePath: "assets/clip.mp4",
        preset: "webm",
        crf: 50,
        width: 32,
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as any;
      expect(body.asset.path).toBe("assets/media/clip-converted.webm");
      const bytes = fs.readFileSync(path.join(dir, body.asset.path));
      expect(bytes.byteLength).toBeGreaterThan(0);
    },
    45000
  );

  it("rejects trim without a positive duration", async () => {
    ensureClip();
    const res = await post("/__nova_api/media/trim", {
      sourcePath: "assets/clip.mp4",
      startSec: 0,
      durationSec: 0,
    });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/durationSec/);
  });

  it("rejects an invalid crop rectangle", async () => {
    ensureClip();
    const res = await post("/__nova_api/media/crop", {
      sourcePath: "assets/clip.mp4",
      crop: { x: 0, y: 0, w: 0, h: 0 },
    });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/crop/);
  });
});

describe("Studio API: /assets static files", () => {
  it("serves a project asset with the right content type", async () => {
    const res = await fetch(`http://127.0.0.1:${PORT}/assets/logo.svg`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("image/svg+xml");
    expect(await res.text()).toBe("<svg></svg>");
  });

  it("404s a missing asset", async () => {
    const res = await fetch(`http://127.0.0.1:${PORT}/assets/nope.png`);
    expect(res.status).toBe(404);
  });

  it("forbids path traversal outside the project", async () => {
    const res = await fetch(`http://127.0.0.1:${PORT}/assets/..%2f..%2fpackage.json`);
    expect(res.status).toBe(403);
  });
});

describe("Studio UI: media context menu wiring", () => {
  it("ships the menu, menu id, and extract call in the Studio shell", async () => {
    const res = await fetch(`http://127.0.0.1:${PORT}/studio`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("showMediaMenu");
    expect(html).toContain("__nova_media_menu");
    expect(html).toContain("nova:contextmenu");
    expect(html).toContain("/__nova_api/media/extract-frame");
  });

  it("ships the asset panel button and wiring in the Studio shell", async () => {
    const res = await fetch(`http://127.0.0.1:${PORT}/studio`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("openAssetsPanel");
    expect(html).toContain("__nova_assets_panel");
    expect(html).toContain("/__nova_api/assets/import");
    expect(html).toContain("/__nova_api/assets/remove");
  });

  it("ships the contextmenu bridge in the preview page", async () => {
    const res = await fetch(`http://127.0.0.1:${PORT}/`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("nova:contextmenu");
    expect(html).toContain("__nova_studio_bridge");
  });
});
