import { describe, it, expect } from "vitest";
import { Tokenizer, Parser } from "@nova/language";
import { WebCompiler, novaIconNames } from "@nova/web-engine";

function rootOf(src: string) {
  const result = new Parser(new Tokenizer(src).tokenize(), "App.nv", 1, 1).parse();
  if (!result.root) throw new Error("expected a root element");
  return result.root;
}

function compile(src: string): string {
  const compiler = new WebCompiler();
  return compiler.compileToHtml(rootOf(src), {});
}

describe("the icon set", () => {
  it("inlines the icon as an SVG", () => {
    const html = compile('component App { render { view { icon(name: "check") } } }');
    expect(html).toContain("<svg");
    expect(html).toContain('class="nova-icon nova-icon--check"');
    expect(html).toContain('viewBox="0 0 24 24"');
    expect(html).toContain('data-nova-icon="check"');
    expect(html).toContain("<path");
    expect(html).toContain('fill="none"');
    expect(html).toContain('stroke="currentColor"');
  });

  it("is hidden from the screen readers when it carries no label", () => {
    const html = compile('component App { render { view { icon(name: "check") } } }');
    expect(html).toContain('aria-hidden="true"');
    expect(html).not.toContain("aria-label=");
  });

  it("is announced when the author gives it a label", () => {
    const html = compile('component App { render { view { icon(name: "check", title: "Done") } } }');
    expect(html).toContain('role="img"');
    expect(html).toContain('aria-label="Done"');
    expect(html).not.toContain('aria-hidden="true"');
  });

  it("takes a size", () => {
    const html = compile('component App { render { view { icon(name: "check", size: 32) } } }');
    expect(html).toContain('width="32"');
    expect(html).toContain('height="32"');
  });

  it("falls back to a sane size", () => {
    const html = compile('component App { render { view { icon(name: "check", size: 0) } } }');
    expect(html).toContain('width="20"');
  });

  it("shows an unknown name instead of failing silently", () => {
    const html = compile('component App { render { view { icon(name: "not-an-icon") } } }');
    expect(html).toContain("nova-icon--unknown");
    expect(html).toContain('data-nova-icon="not-an-icon"');
    expect(html).toContain('stroke-dasharray="3 3"');
  });

  it("escapes the name it echoes back", () => {
    const html = compile('component App { render { view { icon(name: "a\\" onload=\\"x") } } }');
    // The quote is escaped, so the value cannot break out of the attribute.
    expect(html).toContain("&quot;");
    expect(html).not.toContain('data-nova-icon="a" onload="x"');
  });

  it("keeps the author's class and id", () => {
    const html = compile('component App { render { view { icon(name: "check", class: "my-icon", id: "i") } } }');
    expect(html).toContain('class="nova-icon nova-icon--check my-icon"');
    expect(html).toContain('id="i"');
  });

  it("ships a small, curated set", () => {
    const names = novaIconNames();
    expect(names.length).toBeGreaterThan(15);
    expect(names.length).toBeLessThan(60);
    expect(names).toContain("check");
    expect(names).toContain("user");
    // Every name is unique and lowercase.
    expect(new Set(names).size).toBe(names.length);
    expect(names.every((n) => n === n.toLowerCase())).toBe(true);
  });

  it("ships the icon styles with the page", () => {
    const html = compile('component App { render { view { icon(name: "check") } } }');
    expect(html).toContain(".nova-icon {");
  });
});
