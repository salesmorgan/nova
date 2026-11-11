import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import {
  readFontMetrics,
  metricFallbackCss,
  fontStackWithFallback,
  FALLBACK_BASELINE,
  downloadFontFile,
  addFontToManifest,
  WebCompiler,
} from "@nova/web-engine";
import { Tokenizer, Parser } from "@nova/language";

const SYSTEM_FONT = path.join(process.env.windir || "C:\\Windows", "Fonts", "arial.ttf");

describe("readFontMetrics", () => {
  it("reads the vertical metrics of a real font file", () => {
    if (!fs.existsSync(SYSTEM_FONT)) return;
    const metrics = readFontMetrics(SYSTEM_FONT);
    expect(metrics).toBeDefined();
    expect(metrics!.unitsPerEm).toBeGreaterThan(0);
    expect(metrics!.ascent).toBeGreaterThan(0);
    expect(metrics!.descent).toBeLessThanOrEqual(0);
    expect(metrics!.capHeight).toBeGreaterThan(0);
  });

  it("answers undefined for a file that is not a font", () => {
    const tmp = path.join(os.tmpdir(), `nova-not-a-font-${Date.now()}.ttf`);
    fs.writeFileSync(tmp, "definitely not a font file");
    try {
      expect(readFontMetrics(tmp)).toBeUndefined();
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  });
});

describe("metricFallbackCss", () => {
  const inter = { unitsPerEm: 2048, ascent: 1984, descent: -494, lineGap: 0, capHeight: 1490 };

  it("tunes the fallback to the real font's metrics", () => {
    const css = metricFallbackCss("Inter", "sans-serif", inter);
    expect(css).toContain('font-family: "Inter Nova Fallback"');
    expect(css).toContain('src: local("Arial")');
    expect(css).toContain("font-display: swap");
    // Inter's cap height ratio (1490/2048 ≈ 0.7275) vs Arial's (1467/2048 ≈ 0.7163).
    expect(css).toMatch(/size-adjust: 101\.\d+%;/);
    expect(css).toMatch(/ascent-override: 95\.\d+%;/);
  });

  it("picks the baseline per category", () => {
    expect(metricFallbackCss("Playfair Display", "serif", inter)).toContain('local("Times New Roman")');
    expect(metricFallbackCss("JetBrains Mono", "monospace", inter)).toContain('local("Courier New")');
    expect(metricFallbackCss("Lato", undefined, inter)).toContain('local("Arial")');
  });

  it("refuses to emit anything without metrics", () => {
    expect(metricFallbackCss("Inter", "sans-serif", undefined)).toBe("");
  });

  it("the baseline metrics are sane for every category", () => {
    for (const key of Object.keys(FALLBACK_BASELINE)) {
      const base = FALLBACK_BASELINE[key];
      expect(base.unitsPerEm).toBeGreaterThan(0);
      expect(base.ascent).toBeGreaterThan(0);
      expect(base.descent).toBeLessThan(0);
      expect(base.capHeight).toBeGreaterThan(0);
      expect(base.capHeight).toBeLessThan(base.ascent);
    }
  });
});

describe("fontStackWithFallback", () => {
  it("inserts the fallback right after the family it tunes", () => {
    const stack = fontStackWithFallback(["Lato", "Inter"], new Set(["Inter"]));
    const parts = stack.split(", ");
    expect(parts.indexOf('"Inter Nova Fallback"')).toBe(parts.indexOf('"Inter"') + 1);
    expect(stack).not.toContain("Lato Nova Fallback");
  });
});

describe("the download stores the metrics in the manifest", () => {
  it("nova fonts add persists the metrics next to the source", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nova-font-metrics-"));
    try {
      fs.writeFileSync(
        path.join(dir, "nova.project.json"),
        JSON.stringify({ name: "Fonts", version: "0.1.0", schemaVersion: 1, entry: "src/index.nv" })
      );
      // A synthetic fetch: the CSS request returns a Google-Fonts-shaped
      // stylesheet pointing at a real (system) TTF so the metrics are real.
      const hasFont = fs.existsSync(SYSTEM_FONT);
      const cssText =
        "@font-face { font-family: 'Inter'; font-weight: 400; font-style: normal; " +
        "url(data:x) url('https://example.invalid/inter.woff2') format('woff2'); }";
      const cssForFetch = hasFont
        ? cssText.replace("url(data:x) url('https://example.invalid/inter.woff2')", "url(https://example.invalid/inter.woff2)")
        : cssText;
      const fontBytes = hasFont ? fs.readFileSync(SYSTEM_FONT) : Buffer.alloc(0);
      let call = 0;
      const result = await downloadFontFile({
        family: "Inter",
        projectDir: dir,
        fetchImpl: (async () => {
          call += 1;
          return call === 1
            ? new Response(cssForFetch, { status: 200 })
            : new Response(new Uint8Array(fontBytes), { status: 200 });
        }) as unknown as typeof fetch,
      });
      if (fs.existsSync(SYSTEM_FONT)) {
        expect(result.ok).toBe(true);
        expect(result.metrics).toBeDefined();
        const added = addFontToManifest(dir, result.family, result.source, [400], result.metrics);
        expect(added.ok).toBe(true);
        const manifest = JSON.parse(fs.readFileSync(path.join(dir, "nova.project.json"), "utf-8"));
        expect(manifest.settings.fonts[0].metrics.unitsPerEm).toBeGreaterThan(0);
      } else {
        expect(result.ok).toBe(false);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the compiled page carries the metric fallback", () => {
  const compile = (fonts: any[]): string => {
    const source = 'component App { render { view { text(content: "hi") } } }';
    const tokens = new Tokenizer(source).tokenize();
    const result = new Parser(tokens, "index.nv").parse();
    return new WebCompiler().compileToHtml(result.root!, { fonts }) as unknown as string;
  };

  it("emits the adjusted @font-face and names it in the stack", () => {
    const html = compile([
      {
        family: "Inter",
        source: "assets/fonts/inter-400.woff2",
        weights: [400],
        metrics: { unitsPerEm: 2048, ascent: 1984, descent: -494, lineGap: 0, capHeight: 1490 },
      },
    ]);
    expect(html).toContain('"Inter Nova Fallback"');
    expect(html).toMatch(/size-adjust: 101\.\d+%;/);
    expect(html).toMatch(/@font-face \{ font-family: "Inter"; src: url\("\/assets\/fonts\/inter-400\.woff2"\)/);
  });

  it("a font without metrics renders exactly as before (no fallback block)", () => {
    const html = compile([{ family: "Lato", source: "assets/fonts/lato.woff2" }]);
    expect(html).not.toContain("Nova Fallback");
    expect(html).toContain('font-family: "Lato"');
  });
});
