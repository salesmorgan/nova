import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { DevServer } from "@nova/web-engine";
import * as fs from "node:fs";
import * as path from "node:path";

let dir = "";
let server: DevServer;
let PORT = 0;

const CSS = `
  @font-face {
    font-family: 'Lato';
    font-style: normal;
    font-weight: 400;
    src: url(https://fonts.gstatic.com/s/lato/v1/lato.woff2) format('woff2');
  }
`;
const WOFF2 = Buffer.from([0x77, 0x4f, 0x46, 0x32, 9, 9, 9, 9, 9]);

function makeProject(): string {
  const root = path.join(process.cwd(), `tmp-fontdl-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.mkdirSync(path.join(root, "assets"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "nova.project.json"),
    JSON.stringify({ name: "FontDl", version: "0.1.0", schemaVersion: 1, entry: "src/index.nv" }, null, 2)
  );
  fs.writeFileSync(path.join(root, "src", "index.nv"), 'component App { render { view { text(content: "hi") } } }');
  return root;
}

beforeEach(async () => {
  dir = makeProject();
  server = new DevServer();
  // The test never touches the network.
  server.fontFetchImpl = (async (url: any) => {
    if (String(url).includes("css2")) {
      return { ok: true, status: 200, text: async () => CSS } as any;
    }
    return {
      ok: true,
      status: 200,
      arrayBuffer: async () => WOFF2.buffer.slice(WOFF2.byteOffset, WOFF2.byteOffset + WOFF2.byteLength),
    } as any;
  }) as any;
  PORT = await server.start(path.join(dir, "src", "index.nv"), 0);
});

afterEach(async () => {
  await server.stop();
  if (dir && fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("Studio API: /__nova_api/fonts/add", () => {
  it("downloads a font and self-hosts it", async () => {
    const res = await fetch(`http://127.0.0.1:${PORT}/__nova_api/fonts/add`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ family: "Lato" }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.success).toBe(true);
    expect(body.family).toBe("Lato");
    expect(body.source).toBe("assets/fonts/lato-400.woff2");

    // The file is in the project's assets.
    expect(fs.existsSync(path.join(dir, "assets", "fonts", "lato-400.woff2"))).toBe(true);

    // The manifest points at it.
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, "nova.project.json"), "utf-8"));
    expect(manifest.settings.fonts[0].family).toBe("Lato");
    expect(manifest.settings.fonts[0].source).toBe("assets/fonts/lato-400.woff2");
  });

  it("reports the download in the fonts it returns", async () => {
    await fetch(`http://127.0.0.1:${PORT}/__nova_api/fonts/add`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ family: "Lato" }),
    });
    const res = await fetch(`http://127.0.0.1:${PORT}/__nova_api/fonts`);
    const body = (await res.json()) as any;
    const lato = body.families.find((font: any) => font.family === "Lato");
    expect(lato.installed).toBe(true);
  });

  it("rejects a missing family", async () => {
    const res = await fetch(`http://127.0.0.1:${PORT}/__nova_api/fonts/add`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/family/);
  });

  it("reports a family that cannot be fetched", async () => {
    server.fontFetchImpl = (async () => ({ ok: false, status: 404, text: async () => "" })) as any;
    const res = await fetch(`http://127.0.0.1:${PORT}/__nova_api/fonts/add`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ family: "Lato" }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as any;
    expect(body.success).toBe(false);
    expect(body.error).toMatch(/404/);
  });
});

describe("Studio UI: the design panel's three font sections", () => {
  it("has the fonts, the downloading and the downloads sections", async () => {
    const res = await fetch(`http://127.0.0.1:${PORT}/studio`);
    const html = await res.text();
    expect(html).toContain("designSectionTitle('Fonts')");
    expect(html).toContain("designSectionTitle('Downloading')");
    expect(html).toContain("designSectionTitle('Downloads')");
  });

  it("previews a font in that font", async () => {
    const res = await fetch(`http://127.0.0.1:${PORT}/studio`);
    const html = await res.text();
    expect(html).toContain("fontPreview");
    expect(html).toContain("The quick brown fox");
    expect(html).toContain("ensureFontFace");
    expect(html).toContain("@font-face");
  });

  it("previews the gradient", async () => {
    const res = await fetch(`http://127.0.0.1:${PORT}/studio`);
    const html = await res.text();
    expect(html).toContain("renderGradientPreview");
    expect(html).toContain("gradientPreview.style.backgroundImage");
  });

  it("can download a font from the panel", async () => {
    const res = await fetch(`http://127.0.0.1:${PORT}/studio`);
    const html = await res.text();
    expect(html).toContain("/__nova_api/fonts/add");
    expect(html).toContain("Downloading...");
    expect(html).toContain("Search the catalog");
  });
});
