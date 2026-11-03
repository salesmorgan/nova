import { describe, it, expect, beforeAll } from "vitest";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { Parser, Tokenizer } from "@nova/language";
import { WebCompiler } from "@nova/web-engine";
import type { ElementNode } from "@nova/project-model";

/** The Rust kernel crate (the parity CLI binary). */
const CRATE = path.resolve("packages/language-kernel-rs");
const EXE = path.join(
  CRATE,
  "target",
  "debug",
  process.platform === "win32" ? "nova-language-kernel.exe" : "nova-language-kernel"
);
const kernelReady = fs.existsSync(EXE);

/** The corpus the renderer slice supports: fully static subtrees (no
 * directives, no component expansion, no interpolation, no responsive keys).
 * Every fixture must ALSO parse identically in the TS kernel - the render
 * parity across two independent ecosystems is exactly the shipped gate. */
function corpus(): { name: string; source: string }[] {
  return [
    { name: "element mapping", source: 'component App { render { view { heading(level: "3", content: "Hi") text(content: "a<b & c") image(src: "/logo.png", alt: "logo") list { item(content: "one") item(content: "two") } link(href: "/docs", content: "Docs") button(label: "Save") } } }' },
    { name: "heading aliases", source: 'component App { render { view { h1(content: "Top") h4(content: "Side") } } }' },
    { name: "unknown tag falls back to div", source: 'component App { render { view { noodle(content: "x") } } }' },
    { name: "void + empty + valueless bool", source: 'component App { render { view { input(type: "text", value: "") image(src: "a.png") } } }' },
    { name: "styles inline", source: 'component App { render { view(style_color: "red", style_background: "yellow") { text(content: "v") } badge(text: "new") } } }' },
    { name: "style attribute never leaks", source: 'component App { render { view(class: "hero", style: "x") { text(content: "y") } } }' },
    { name: "url sanitizers", source: 'component App { render { view { link(href: "javascript:alert(1)", content: "bad") link(href: "https://nova.dev/x?a=1&b=2", content: "good") image(src: "data:image/png;base64,AAAA", alt: "raster") image(src: "data:image/svg+xml;base64,AAAA") input(type: "file") } } }' },
    { name: "css injection blocked", source: 'component App { render { view(style_color: "red; position: absolute") { heading(content: "t", style_background: "url(javascript:alert(1))") } } }' },
    { name: "safe event + form controls", source: 'component App { render { form(action: "/save", method: "post", validate: "signup", optimistic: "draft") { button(onclick: "submitForm", disabled: "true") } } }' },
    { name: "raw inline handlers are dropped", source: 'component App { render { button(onclick: "javascript:steal()", label: "t") } }' },
    { name: "table depth rules", source: 'component App { render { table(sort: "name", pagesize: "5") { header(content: "Col A") header(content: "Col B") row { cell(content: "a") cell(content: "b") header(content: "in-row") } } } }' },
    { name: "custom component wrapper", source: 'component App { render { view { Pricing(content: "x") } } }' },
    { name: "component kit", source: 'component App { render { view { card(title: "T", subtitle: "S", footer: "F") { field(label: "Email", help: "h", error: "e", for: "email") { input(type: "email") } stat(label: "L", value: "9", delta: "+1", deltaTone: "down") badge(tone: "danger", text: "err") icon(name: "check", size: "32") icon(name: "no-such") } } } }' },
    { name: "dialog", source: 'component App { render { dialog(id: "d1", title: "Hello", open: "true") { text(content: "body") } } }' },
    { name: "widget + stylesheet", source: 'component App { render { view { widget(src: "src/islands/gui.ts", props: "x=1", hydration: "idle") stylesheet(src: "src/styles/t.css") } } }' },
    { name: "script raw content", source: 'component App { render { view { script(content: "let a = \\"<b>\\";") } } }' },
    { name: "animation attr", source: 'component App { render { view(animation: "fadeIn 0.3s ease linear, slideUp") { card(animation: "pulse", title: "c") {} } } }' },
    { name: "arbitrary + aria attrs", source: 'component App { render { view { text(content: "x", aria_label: "hi", data_user_id: "u-1", title: "tt", width: "24", hidden: "true") section(tabindex: "0") {} } } }' },
    { name: "escape everything", source: 'component App { render { view { text(content: "\\"", quote: "\'") link(href: "a\\"b", content: "c<>d") } } }' },
    { name: "nested tables", source: 'component App { render { table { row { cell { table { header(content: "inner") } } } } header(content: "outer") } } }' },
  ];
}

describe.skipIf(!kernelReady)("the kernel renders the static slice exactly like the TS renderer", () => {
  let compiler: WebCompiler;

  beforeAll(() => {
    compiler = new WebCompiler();
  });

  it.each(corpus().map((f) => [f.name, f.source] as const))("renders %s identically", (name, source) => {
    const tokens = new Tokenizer(source).tokenize();
    const parsed = new Parser(tokens as never).parse() as unknown as {
      root: ElementNode | null;
      diagnostics: unknown[];
    };
    expect(parsed.root, `${name}: the TS parser must produce a root for the corpus`).toBeTruthy();
    const tsHtml = (
      compiler as unknown as {
        renderNode: (
          node: ElementNode,
          resolver?: never,
          depth?: number,
          token?: never,
          bridge?: boolean
        ) => string;
      }
    ).renderNode(parsed.root!, undefined, 0, undefined, false);

    const out = JSON.parse(
      execFileSync(EXE, ["render"], { input: source, encoding: "utf-8" })
    ) as { ok: boolean; kind?: string; html?: string };
    if (!out.ok) {
      throw new Error(`kernel refused the fixture (${out.kind}) - the corpus is ahead of the slice: ${name}`);
    }
    expect(out.html, name).toBe(tsHtml);
  });
});
