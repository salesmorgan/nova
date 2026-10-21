import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { Tokenizer, Parser } from "@nova/language";
import { WebCompiler, novaFontCatalog, findNovaFontFamily, googleFontsCssUrl } from "@nova/web-engine";
import { validateProjectManifest } from "@nova/project-model";
import { fontAddResult, fontsListResult, fontSlug } from "@nova/cli";
import * as fs from "node:fs";
import * as path from "node:path";

function rootOf(src: string) {
  const result = new Parser(new Tokenizer(src).tokenize(), "App.nv", 1, 1).parse();
  if (!result.root) throw new Error("expected a root element");
  return result.root;
}

function compile(src: string, options: Record<string, unknown> = {}): string {
  const compiler = new WebCompiler();
  return compiler.compileToHtml(rootOf(src), options as any);
}

describe("the font catalog", () => {
  it("knows the real family names", () => {
    const names = novaFontCatalog().map((font) => font.family);
    for (const expected of [
      "Inter",
      "Roboto",
      "Playfair Display",
      "JetBrains Mono",
      "Dancing Script",
      "Bebas Neue",
      "Cormorant Garamond",
    ]) {
      expect(names).toContain(expected);
    }
  });

  it("covers every category", () => {
    const categories = new Set(novaFontCatalog().map((font) => font.category));
    expect(categories.has("sans-serif")).toBe(true);
    expect(categories.has("serif")).toBe(true);
    expect(categories.has("display")).toBe(true);
    expect(categories.has("handwriting")).toBe(true);
    expect(categories.has("monospace")).toBe(true);
  });

  it("has no duplicate families", () => {
    const names = novaFontCatalog().map((font) => font.family);
    expect(new Set(names).size).toBe(names.length);
  });

  it("finds a family by its name, whatever the case", () => {
    expect(findNovaFontFamily("inter")?.family).toBe("Inter");
    expect(findNovaFontFamily("  Playfair Display ")?.family).toBe("Playfair Display");
    expect(findNovaFontFamily("Not A Font")).toBeUndefined();
  });

  it("builds the request for a family", () => {
    const url = googleFontsCssUrl("Playfair Display", [400, 700]);
    expect(url).toContain("family=Playfair+Display");
    expect(url).toContain("wght@400;700");
    expect(url).toContain("display=swap");
  });
});

describe("the font commands", () => {
  let dir = "";

  beforeEach(() => {
    dir = path.join(process.cwd(), `tmp-fonts-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
    fs.mkdirSync(path.join(dir, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "nova.project.json"),
      JSON.stringify({ name: "F", version: "0.1.0", schemaVersion: 1, entry: "src/index.nv" }, null, 2)
    );
    fs.writeFileSync(path.join(dir, "src", "index.nv"), 'component App { render { view { text(content: "hi") } } }');
  });

  afterEach(() => {
    if (dir && fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  });

  it("lists the catalog", () => {
    const result = fontsListResult(dir);
    expect(result.ok).toBe(true);
    expect(result.output).toContain("Inter");
    expect(result.output).toContain("monospace:");
  });

  it("marks the fonts the project already has", () => {
    const manifestPath = path.join(dir, "nova.project.json");
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf-8"));
    manifest.settings = { fonts: [{ family: "Inter", source: "assets/fonts/inter.woff2" }] };
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
    const result = fontsListResult(dir);
    expect(result.output).toContain("* Inter");
  });

  it("slugifies a family name", () => {
    expect(fontSlug("Playfair Display")).toBe("playfair-display");
    expect(fontSlug("DM Serif Text")).toBe("dm-serif-text");
  });

  it("downloads a font and self-hosts it", async () => {
    const css = `
      @font-face {
        font-family: 'Inter';
        font-style: normal;
        font-weight: 400;
        src: url(https://fonts.gstatic.com/s/inter/v1/inter.woff2) format('woff2');
      }
    `;
    const woff2 = Buffer.from([0x77, 0x4f, 0x46, 0x32, 1, 2, 3, 4]);
    const calls: string[] = [];
    const result = await fontAddResult(dir, {
      family: "Inter",
      weight: 400,
      fetchImpl: (async (url: any) => {
        calls.push(String(url));
        if (String(url).includes("css2")) {
          return { ok: true, status: 200, text: async () => css } as any;
        }
        return { ok: true, status: 200, arrayBuffer: async () => woff2.buffer.slice(woff2.byteOffset, woff2.byteOffset + woff2.byteLength) } as any;
      }) as any,
    });
    expect(result.ok).toBe(true);

    // The file is in the project's assets.
    const fontFile = path.join(dir, "assets", "fonts", "inter-400.woff2");
    expect(fs.existsSync(fontFile)).toBe(true);
    expect(fs.readFileSync(fontFile).length).toBe(woff2.length);

    // The manifest points at it.
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, "nova.project.json"), "utf-8"));
    expect(manifest.settings.fonts[0].family).toBe("Inter");
    expect(manifest.settings.fonts[0].source).toBe("assets/fonts/inter-400.woff2");

    // The CSS was asked for first, then the file.
    expect(calls[0]).toContain("fonts.googleapis.com");
    expect(calls[1]).toContain("fonts.gstatic.com");
  });

  it("reports a family that cannot be fetched", async () => {
    const result = await fontAddResult(dir, {
      family: "Inter",
      fetchImpl: (async () => ({ ok: false, status: 404, text: async () => "" })) as any,
    });
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/404/);
  });

  it("refuses to run outside a project", async () => {
    const result = await fontAddResult(path.join(process.cwd(), "does-not-exist-xyz"), { family: "Inter" });
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/nova.project.json/);
  });
});

describe("the gradient", () => {
  it("accepts a gradient with two or more colours", () => {
    const result = validateProjectManifest({
      name: "App",
      version: "0.1.0",
      schemaVersion: 1,
      entry: "src/index.nv",
      settings: { themeTokens: { gradient: { type: "linear", angle: 45, colors: ["#38bdf8", "#ec4899"] } } },
    });
    expect(result.valid).toBe(true);
  });

  it("rejects a gradient with one colour", () => {
    const result = validateProjectManifest({
      name: "App",
      version: "0.1.0",
      schemaVersion: 1,
      entry: "src/index.nv",
      settings: { themeTokens: { gradient: { colors: ["#38bdf8"] } } },
    });
    expect(result.valid).toBe(false);
  });

  it("builds the gradient in the page", () => {
    const html = compile('component App { render { view { text(content: "hi") } } }', {
      themeTokens: { gradient: { type: "linear", angle: 135, colors: ["#38bdf8", "#818cf8", "#ec4899"] } },
    });
    expect(html).toContain("linear-gradient(135deg, #38bdf8, #818cf8, #ec4899)");
    expect(html).toContain("--nova-gradient:");
    expect(html).toContain(".nova-gradient {");
  });

  it("builds a radial gradient", () => {
    const html = compile('component App { render { view { text(content: "hi") } } }', {
      themeTokens: { gradient: { type: "radial", colors: ["#111111", "#222222"] } },
    });
    expect(html).toContain("radial-gradient(circle at 50% 0%, #111111, #222222)");
  });

  it("clamps the angle", () => {
    const html = compile('component App { render { view { text(content: "hi") } } }', {
      themeTokens: { gradient: { angle: 900, colors: ["#111111", "#222222"] } },
    });
    expect(html).toContain("linear-gradient(360deg");
  });

  it("ignores a gradient with one colour", () => {
    const html = compile('component App { render { view { text(content: "hi") } } }', {
      themeTokens: { gradient: { colors: ["#111111"] } },
    });
    expect(html).not.toContain("linear-gradient");
  });
});

describe("the animation of the text and the sections", () => {
  it("animates a text element", () => {
    const html = compile('component App { render { view { text(content: "hi", animation: "fadeIn") } } }', {
      motion: { animations: [{ name: "fadeIn", keyframes: [{ offset: 0, properties: { opacity: 0 } }], duration: "0.3s" }] },
    });
    expect(html).toContain('data-nv-anim="fadeIn"');
  });

  it("animates a section", () => {
    const html = compile('component App { render { view { section(animation: "slideUp") { text(content: "hi") } } } }', {
      motion: { animations: [{ name: "slideUp", keyframes: [{ offset: 0, properties: { opacity: 0 } }], duration: "0.3s" }] },
    });
    expect(html).toContain('data-nv-anim="slideUp"');
  });

  it("animates a component too", () => {
    const html = compile('component App { render { view { card(animation: "fadeIn") { text(content: "hi") } } } }', {
      motion: { animations: [{ name: "fadeIn", keyframes: [{ offset: 0, properties: { opacity: 0 } }], duration: "0.3s" }] },
    });
    expect(html).toContain('data-nv-anim="fadeIn"');
    expect(html).toContain('data-nova-component="card"');
  });

  it("drops an animation the project does not define", () => {
    const html = compile('component App { render { view { text(content: "hi", animation: "fadeIn") } } }', {
      motion: { animations: [{ name: "other", keyframes: [{ offset: 0, properties: { opacity: 0 } }], duration: "0.3s" }] },
    });
    expect(html).not.toContain('data-nv-anim="fadeIn"');
  });
});
