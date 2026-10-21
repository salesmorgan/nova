import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { DevServer } from "@nova/web-engine";
import * as fs from "node:fs";
import * as path from "node:path";

let dir = "";
let server: DevServer;
let PORT = 0;

function makeProject(): string {
  const root = path.join(process.cwd(), `tmp-design-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.mkdirSync(path.join(root, "assets"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "nova.project.json"),
    JSON.stringify(
      {
        name: "Design",
        version: "0.1.0",
        schemaVersion: 1,
        entry: "src/index.nv",
        settings: { fonts: [{ family: "Inter", source: "assets/fonts/inter.woff2" }] },
      },
      null,
      2
    )
  );
  fs.writeFileSync(path.join(root, "src", "index.nv"), 'component App { render { view { text(content: "hi") } } }');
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

describe("Studio API: /__nova_api/fonts", () => {
  it("serves the catalog with the real family names", async () => {
    const res = await fetch(`http://127.0.0.1:${PORT}/__nova_api/fonts`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.success).toBe(true);
    const names = body.families.map((font: any) => font.family);
    expect(names).toContain("Inter");
    expect(names).toContain("Playfair Display");
    expect(names.length).toBeGreaterThan(100);
  });

  it("marks the fonts the project already has", async () => {
    const res = await fetch(`http://127.0.0.1:${PORT}/__nova_api/fonts`);
    const body = (await res.json()) as any;
    const inter = body.families.find((font: any) => font.family === "Inter");
    expect(inter.installed).toBe(true);
    const other = body.families.find((font: any) => font.family === "Lato");
    expect(other.installed).toBe(false);
  });
});

describe("Studio API: /__nova_api/theme", () => {
  it("saves the fonts and the gradient", async () => {
    const res = await fetch(`http://127.0.0.1:${PORT}/__nova_api/theme`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        theme: "dark",
        themeTokens: { primaryColor: "#ff0000", gradient: { type: "linear", angle: 90, colors: ["#111111", "#222222"] } },
        fonts: [{ family: "Lato", source: "assets/fonts/lato.woff2" }],
      }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.success).toBe(true);
    expect(body.fonts[0].family).toBe("Lato");

    // The manifest has it.
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, "nova.project.json"), "utf-8"));
    expect(manifest.settings.fonts[0].family).toBe("Lato");
    expect(manifest.settings.themeTokens.gradient.colors).toEqual(["#111111", "#222222"]);
  });
});

describe("Studio UI: the design panel and the animation menu", () => {
  it("ships the design panel, the font picker and the gradient editor", async () => {
    const res = await fetch(`http://127.0.0.1:${PORT}/studio`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("openDesignPanel");
    expect(html).toContain("__nova_design_panel");
    expect(html).toContain("btn-design");
    expect(html).toContain("/__nova_api/fonts");
    expect(html).toContain("Add a stop");
    expect(html).toContain("Apply the gradient to the selected element");
  });

  it("ships the animate entries in the right-click menu", async () => {
    const res = await fetch(`http://127.0.0.1:${PORT}/studio`);
    const html = await res.text();
    expect(html).toContain("Animate the text...");
    expect(html).toContain("Animate the section...");
    expect(html).toContain("Gradient...");
    expect(html).toContain("openAnimateDialog");
    expect(html).toContain("/__nova_api/motion");
  });
});
