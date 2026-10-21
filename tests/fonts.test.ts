import { describe, it, expect } from "vitest";
import { Tokenizer, Parser } from "@nova/language";
import { WebCompiler } from "@nova/web-engine";
import { validateProjectManifest } from "@nova/project-model";

function rootOf(src: string) {
  const result = new Parser(new Tokenizer(src).tokenize(), "App.nv", 1, 1).parse();
  if (!result.root) throw new Error("expected a root element");
  return result.root;
}

const SOURCE = 'component App { render { view { text(content: "hi") } } }';

function compileWithFonts(fonts: any[]): string {
  const compiler = new WebCompiler();
  return compiler.compileToHtml(rootOf(SOURCE), { fonts });
}

describe("the fonts: the manifest", () => {
  it("accepts a self-hosted font", () => {
    const result = validateProjectManifest({
      name: "App",
      version: "0.1.0",
      schemaVersion: 1,
      entry: "src/index.nv",
      settings: { fonts: [{ family: "Inter", source: "assets/fonts/inter.woff2", weights: [400, 700] }] },
    });
    expect(result.valid).toBe(true);
    expect(result.manifest?.settings?.fonts?.[0].family).toBe("Inter");
  });

  it("rejects a font without a family or a source", () => {
    const result = validateProjectManifest({
      name: "App",
      version: "0.1.0",
      schemaVersion: 1,
      entry: "src/index.nv",
      settings: { fonts: [{ family: "Inter" }] },
    });
    expect(result.valid).toBe(false);
  });

  it("rejects a font that comes from a remote host", () => {
    const result = validateProjectManifest({
      name: "App",
      version: "0.1.0",
      schemaVersion: 1,
      entry: "src/index.nv",
      settings: { fonts: [{ family: "Inter", source: "https://fonts.example.com/inter.woff2" }] },
    });
    expect(result.valid).toBe(false);
  });

  it("rejects a fonts setting that is not a list", () => {
    const result = validateProjectManifest({
      name: "App",
      version: "0.1.0",
      schemaVersion: 1,
      entry: "src/index.nv",
      settings: { fonts: "Inter" },
    });
    expect(result.valid).toBe(false);
  });
});

describe("the fonts: the compiled page", () => {
  it("emits a font-face for every font", () => {
    const html = compileWithFonts([
      { family: "Inter", source: "assets/fonts/inter.woff2", weights: [400, 700] },
    ]);
    expect(html).toContain("@font-face");
    expect(html).toContain('font-family: "Inter"');
    expect(html).toContain('src: url("/assets/fonts/inter.woff2")');
    expect(html).toContain('format("woff2")');
    expect(html).toContain("font-weight: 400, 700;");
    expect(html).toContain("font-display: swap;");
  });

  it("makes the first font the page's font", () => {
    const html = compileWithFonts([
      { family: "Inter", source: "assets/fonts/inter.woff2" },
      { family: "JetBrains Mono", source: "assets/fonts/mono.woff2" },
    ]);
    expect(html).toContain("--nova-font: ");
    expect(html).toContain('"Inter", "JetBrains Mono"');
    expect(html).toContain("font-family: var(--nova-font");
  });

  it("falls back to the system stack when there is no font", () => {
    const html = compileWithFonts([]);
    expect(html).not.toContain("@font-face");
    expect(html).toContain("--nova-font: -apple-system");
  });

  it("ignores a font whose family would break out of the CSS", () => {
    const html = compileWithFonts([{ family: 'Inter"; } body { display: none', source: "assets/x.woff2" }]);
    expect(html).not.toContain("@font-face");
  });

  it("ignores a font whose source would break out of the CSS", () => {
    const html = compileWithFonts([{ family: "Inter", source: "assets/x.woff2); } body { display: none" }]);
    expect(html).not.toContain("@font-face");
  });

  it("ignores a font that comes from a remote host", () => {
    const html = compileWithFonts([{ family: "Inter", source: "https://fonts.example.com/inter.woff2" }]);
    expect(html).not.toContain("@font-face");
  });
});
