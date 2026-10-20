import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { DevServer, generateImagePlaceholder, renderStudioHtml } from "@nova/web-engine";

/** The port of the running server (0: the OS picks a free one). */
let PORT = 0;

const PNG_64x64_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAjklEQVR4nO3PAQkAAADCMOO8fx7DGEMEYQF+GaapXuAPME31An+AaaoX+ANMU73AH2Ca6gX+ANNUL/AHmKZ6gT/ANNUL/AGmqV7gDzBN9QJ/gGmqF/gDTFO9wB9gmuoF/gDTVC/wB5imeoE/wDTVC/wBpqle4A8wTfUCf4Bpqhf4A0xTvcAfYJrqBf4A0wLzk8EPy5cjEQAAAABJRU5ErkJggg==";

let dir = "";
let server: DevServer;

function makeProject(): string {
  const root = path.join(
    process.cwd(),
    `tmp-studio-lqip-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
  );
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.mkdirSync(path.join(root, "assets"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "nova.project.json"),
    JSON.stringify({ name: "Lqip", version: "0.1.0", schemaVersion: 1, entry: "src/index.nv" }, null, 2)
  );
  fs.writeFileSync(
    path.join(root, "src", "index.nv"),
    `component App {\n  render {\n    view(class: "root") {\n      image(src: "assets/hero.png", alt: "Hero")\n    }\n  }\n}\n`
  );
  fs.writeFileSync(path.join(root, "assets", "hero.png"), Buffer.from(PNG_64x64_BASE64, "base64"));
  fs.writeFileSync(path.join(root, "assets", "notes.txt"), "not an image");
  return root;
}

function post(payload: unknown): Promise<Response> {
  return fetch(`http://127.0.0.1:${PORT}/__nova_api/media/lqip`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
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

describe("image placeholder: generateImagePlaceholder", () => {
  it("returns the blur-up placeholder without writing any file", async () => {
    const before = fs.readdirSync(path.join(dir, "assets")).sort();

    const placeholder = await generateImagePlaceholder({
      projectDir: dir,
      sourcePath: "assets/hero.png",
    });

    expect(placeholder.lqip).toMatch(/^data:image\/jpeg;base64,/);
    expect(placeholder.dominantColor).toMatch(/^#[0-9a-f]{6}$/);
    expect(placeholder.width).toBe(64);
    expect(placeholder.height).toBe(64);

    // Nothing was written into the project.
    expect(fs.readdirSync(path.join(dir, "assets")).sort()).toEqual(before);
  }, 30000);

  it("fails for a file that is not an image", async () => {
    await expect(
      generateImagePlaceholder({ projectDir: dir, sourcePath: "assets/notes.txt" })
    ).rejects.toThrow();
  }, 30000);

  it("refuses a path outside the project", async () => {
    await expect(
      generateImagePlaceholder({ projectDir: dir, sourcePath: "../../outside.png" })
    ).rejects.toThrow();
  }, 30000);
});

describe("Studio shell: the blur-up wiring", () => {
  it("asks the server for the placeholder of every local preview image", () => {
    const html = renderStudioHtml("App", "index.nv");
    expect(html).toContain("/__nova_api/media/lqip");
    expect(html).toContain("applyBlurUp");
    expect(html).toContain("scanPreviewImages");
    // The placeholder is shown as the background of the image.
    expect(html).toContain("backgroundImage");
    expect(html).toContain("dominantColor");
  });

  it("keeps remote and inline images untouched", () => {
    const html = renderStudioHtml("App", "index.nv");
    expect(html).toContain("isRemoteImageSrc");
    expect(html).toContain("data:");
  });

  it("can be turned off from the toolbar", () => {
    const html = renderStudioHtml("App", "index.nv");
    expect(html).toContain("toggleLqip");
    expect(html).toContain("resetPreviewImages");
    expect(html).toContain('id="btn-lqip"');
  });
});

describe("Studio API: /__nova_api/media/lqip", () => {
  it("returns the placeholder for a project image", async () => {
    const res = await post({ sourcePath: "assets/hero.png" });
    expect(res.status).toBe(200);

    const body = (await res.json()) as any;
    expect(body.success).toBe(true);
    expect(body.lqip).toMatch(/^data:image\/jpeg;base64,/);
    expect(body.dominantColor).toMatch(/^#[0-9a-f]{6}$/);
    expect(body.width).toBe(64);
    expect(body.height).toBe(64);
  }, 30000);

  it("rejects a missing sourcePath", async () => {
    const res = await post({});
    expect(res.status).toBe(400);
    const body = (await res.json()) as any;
    expect(body.success).toBe(false);
    expect(body.error).toContain("sourcePath");
  }, 30000);

  it("refuses a path outside the project", async () => {
    const res = await post({ sourcePath: "../../../etc/passwd" });
    expect(res.status).toBe(400);
    const body = (await res.json()) as any;
    expect(body.success).toBe(false);
  }, 30000);

  it("reports a file that is not an image instead of crashing", async () => {
    const res = await post({ sourcePath: "assets/notes.txt" });
    expect(res.status).toBe(400);
    const body = (await res.json()) as any;
    expect(body.success).toBe(false);
    expect(body.error).toBeTruthy();
  }, 30000);
});
