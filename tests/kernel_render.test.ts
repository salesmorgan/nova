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

/** The corpus the renderer slice supports: static subtrees plus the slice-2
 * directives (interpolation, if/for) with compile-time-resolvable scope
 * values. Collections must be arrays: the kernel's `serde_json` object maps
 * drop insertion order, so object loops are a documented slice limitation.
 * Every fixture must ALSO parse identically in the TS kernel - the render
 * parity across two independent ecosystems is exactly the shipped gate. */
function corpus(): {
  name: string;
  source: string;
  scope?: Record<string, unknown>;
  components?: Record<string, string>;
}[] {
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

    // --- slice 2: interpolation ---
    {
      name: "interpolation resolves scope values",
      source: 'component App { render { view { text(content: "Hello {name}!") input(value: "{name}", placeholder: "Hi {name}") } } }',
      scope: { name: "Ada" },
    },
    {
      name: "interpolation keeps unresolved refs",
      source: 'component App { render { view { text(content: "Hello {unknown} and {name}") } } }',
      scope: { name: "Ada" },
    },
    {
      name: "interpolation stringifies js values",
      source: 'component App { render { view { text(content: "n={count} f={flag} d={pi} nil={nothing}") } } }',
      scope: { count: 1.5, flag: true, pi: 0.25, nothing: null },
    },
    {
      name: "interpolation dotted paths",
      source: 'component App { render { view { text(content: "{user.name} <{user.id}>") } } }',
      scope: { user: { name: "Ada", id: 7 } },
    },
    {
      name: "interpolation html-escaped in content",
      source: 'component App { render { view { text(content: "tag: {html}") } } }',
      scope: { html: "<b>&'\"" },
    },

    // --- slice 2: if ---
    {
      name: "if active then branch",
      source: 'component App { render { if (count == 1) { text(content: "one") } else { text(content: "other") } } }',
      scope: { count: 1 },
    },
    {
      name: "if active else branch",
      source: 'component App { render { if (count == 1) { text(content: "one") } else { text(content: "other") } } }',
      scope: { count: 2 },
    },
    {
      name: "if without else on false",
      source: 'component App { render { if (hidden) { text(content: "gone") } } }',
      scope: { hidden: false },
    },
    {
      name: "if compound condition",
      source: 'component App { render { if (!(hidden) && (count == 1 || count == 2)) { text(content: "yes") } else { text(content: "no") } } }',
      scope: { hidden: false, count: 2 },
    },
    {
      name: "if triple equality and not equality",
      source: 'component App { render { if (name === "Ada" && nothing !== null) { text(content: "t") } else { text(content: "f") } } }',
      scope: { name: "Ada", nothing: null },
    },
    {
      name: "if numeric comparisons",
      source: 'component App { render { if (n >= 2) { text(content: "big") } else { text(content: "small") } } }',
      scope: { n: 3.5 },
    },
    {
      name: "if missing operand is falsy",
      source: 'component App { render { if (ghost || 0) { text(content: "t") } else { text(content: "f") } } }',
      scope: {},
    },
    {
      name: "if and unresolved comparison",
      source: 'component App { render { if (ghost == null) { text(content: "t") } else { text(content: "f") } } }',
      scope: {},
    },
    {
      name: "if branch with interpolation inside",
      source: 'component App { render { if (count == 1) { text(content: "n is {count}") } else { text(content: "n is not 1") } } }',
      scope: { count: 1 },
    },
    {
      name: "if with interpolation in condition",
      source: 'component App { render { if (count == 2) { text(content: "two") } else { text(content: "no") } } }',
      scope: { count: 2 },
    },

    // --- slice 2: for ---
    {
      name: "for array of strings",
      source: 'component App { render { for (it in items) { text(content: "{it}") } } }',
      scope: { items: ["a", "b", "c"] },
    },
    {
      name: "for array of objects with paths",
      source: 'component App { render { for (row in rows) { text(content: "{row.title} ({row.n})") } } }',
      scope: { rows: [{ title: "A", n: 1 }, { title: "B", n: 2 }] },
    },
    {
      name: "for numeric collection",
      source: 'component App { render { for (n in 3) { text(content: "{n} at {index}") } } }',
      scope: {},
    },
    {
      name: "for empty collection keeps template",
      source: 'component App { render { for (it in items) { text(content: "{it}") } } }',
      scope: { items: [] },
    },
    {
      name: "for with explicit index reference",
      source: 'component App { render { for (it in items) { text(content: "{it}_{it_index}") } } }',
      scope: { items: ["x", "y"] },
    },
    {
      name: "for virtual truncates to 20",
      source: 'component App { render { for (it in items, virtual: "40") { text(content: "{it}") } } }',
      scope: { items: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25] },
    },
    {
      name: "for virtual with custom overscan",
      source: 'component App { render { for (it in items, virtual: "80", overscan: "5") { text(content: "{it}") } } }',
      scope: { items: [1, 2] },
    },
    {
      name: "for inside table emits tbody",
      source: 'component App { render { table { for (it in items) { row { cell(content: "{it}") } } } } }',
      scope: { items: ["a", "b"] },
    },
    {
      name: "for with default each name",
      source: 'component App { render { for (item in items) { text(content: "{item}") } } }',
      scope: { items: ["p", "q"] },
    },
    {
      name: "for body needs no attrs interpolation mask",
      source: 'component App { render { for (it in items) { heading(level: "2", content: "{it.t}") } } }',
      scope: { items: [{ t: "H1" }, { t: "H2" }] },
    },
    {
      name: "nested if inside for body",
      source: 'component App { render { for (it in items) { if (it >= 2) { text(content: "big {it}") } else { text(content: "small {it}") } } } }',
      scope: { items: [1, 2] },
    },
    {
      name: "missing collection renders empty active body",
      source: 'component App { render { for (it in ghost) { text(content: "{it}") } } }',
      scope: {},
    },

    // --- slice 3: component expansion (the registry is parsed .nv sources on
    // both sides; the resolver honors prop defaults + the default slot) ---
    {
      name: "registered component expands",
      source: 'component App { render { view { Card(title: "T") } } }',
      scope: {},
      components: {
        Card: 'component Card(title: "t") { render { view { heading(level: "3", content: "{title}") } } }',
      },
    },
    {
      name: "instance attribute overrides the prop default",
      source: 'component App { render { view { Card(title: "mine") } } }',
      scope: {},
      components: {
        Card: 'component Card(title: "default") { render { view { text(content: "{title}") } } }',
      },
    },
    {
      name: "prop default applies without an attribute (and is interpolated as a binding)",
      source: 'component App { render { view { Card {} } } }',
      scope: {},
      components: {
        Card: 'component Card(label: "lbl") { render { view { text(content: "{label}") } } }',
      },
    },
    {
      name: "default slot receives the instantiation children",
      source: 'component App { render { view { Card(title: "Keep") { text(content: "from parent") } } } }',
      scope: {},
      components: {
        Card: 'component Card(title: "t") { render { view { text(content: "{title}") template(data_nova_slot: "default") { text(content: "replaced") } } } }',
      },
    },
    {
      name: "empty slot outlet renders no children",
      source: 'component App { render { view { Card {} } } }',
      scope: {},
      components: {
        Card: 'component Card() { render { view { template(data_nova_slot: "default") { text(content: "gone") } } } }',
      },
    },
    {
      name: "unregistered component keeps the wrapper div",
      source: 'component App { render { view { Custom(content: "static") { text(content: "kid") } } } }',
      scope: {},
      components: {
        Other: 'component Other() { render { view { text(content: "n/a") } } }',
      },
    },
    {
      name: "nested component expansion",
      source: 'component App { render { view { Card(title: "A") } } }',
      scope: {},
      components: {
        Card: 'component Card(title: "t") { render { view { Badge(text: "{title}") } } }',
        Badge: 'component Badge(text: "b") { render { view { text(content: "badge:{text}") } } }',
      },
    },
    {
      name: "component inside a loop gets the loop scope",
      source: 'component App { render { for (row in rows) { Card(title: "{row.name}") } } }',
      scope: { rows: [{ name: "alpha" }, { name: "beta" }] },
      components: {
        Card: 'component Card(title: "t") { render { view { text(content: "card:{title}") } } }',
      },
    },
    {
      name: "component inside if (both branches render it)",
      source: 'component App { render { if (on) { Card(title: "on") } else { Card(title: "off") } } }',
      scope: { on: false },
      components: {
        Card: 'component Card(title: "t") { render { view { text(content: "state:{title}") } } }',
      },
    },
    {
      name: "component expansion depth is guarded",
      source: 'component App { render { view { Loop {} } } }',
      scope: {},
      components: {
        Loop: 'component Loop() { render { view { Loop {} } } }',
      },
    },
    {
      name: "component with attrs and content in the body",
      source: 'component App { render { view { Card(title: "Mix", note: "N") } } }',
      scope: { who: "site" },
      components: {
        Card: 'component Card(title: "t", note: "n") { render { view(style_color: "teal") { text(content: "{title} / {note} / {who}") } } }',
      },
    },
    // Slice 4: responsive style keys (renderNode-direct semantics — the
    // override keys route to the page stylesheet, which the harness's
    // renderNode call does not hold, so they are dropped from inline styles).
    { name: "responsive key alone drops the style", source: 'component App { render { view(md_padding: "2rem") { } } }' },
    { name: "responsive key with base style keeps base", source: 'component App { render { view(style_color: "red", sm_background: "blue") { } } }' },
    { name: "uppercase breakpoint is responsive too", source: 'component App { render { view(SM_color: "hotpink") { } } }' },
    { name: "2xl breakpoint is responsive", source: 'component App { render { view(2xl_font_size: "32px") { } } }' },
    { name: "non-breakpoint underscore key stays base", source: 'component App { render { view(md2_color: "red") { } } }' },
    { name: "leading underscore key stays base", source: 'component App { render { view(_color: "red") { } } }' },
    { name: "responsive keys inside for loop scope", source: 'component App { render { for (item in things) { view(md_font_size: "18px") { } } } }', scope: { things: [1, 2] } },
  ];
}

/** Prop-default resolver over a parsed `.nv` registry â€” the same shape the
 * SDK registry supplies (defaults skipped when the instantiation provides
 * the prop; children form the `default` slot). */
function pasResolver(
  registry: Record<string, string>
): (tag: string, inst?: { attributes?: Record<string, unknown>; children?: ElementNode[] }) => unknown {
  const parsed = new Map<string, { props: Array<{ name: string; defaultValue?: unknown }>; root: ElementNode }>();
  for (const [tag, source] of Object.entries(registry)) {
    parsed.set(tag, new Parser(new Tokenizer(source).tokenize() as never).parse() as never);
  }
  return (tag, inst) => {
    const def = parsed.get(tag);
    if (!def?.root) return undefined;
    const props: Record<string, unknown> = {};
    for (const prop of def.props ?? []) {
      if (prop.defaultValue === undefined) continue;
      if (inst?.attributes && prop.name in inst.attributes) continue;
      props[prop.name] = prop.defaultValue;
    }
    return { root: def.root, props, slots: { default: inst?.children ?? [] } };
  };
}

describe.skipIf(!kernelReady)("the kernel renders the static + directive slice exactly like the TS renderer", () => {
  let compiler: WebCompiler;

  beforeAll(() => {
    compiler = new WebCompiler();
  });

  it.each(
    corpus().map((f) => [f.name, f.source, f.scope ?? {}, f.components ?? null] as const)
  )("renders %s identically", (name, source, scope, components) => {
    const tokens = new Tokenizer(source).tokenize();
    const parsed = new Parser(tokens as never).parse() as unknown as {
      root: ElementNode | null;
      diagnostics: unknown[];
    };
    expect(parsed.root, `${name}: the TS parser must produce a root for the corpus`).toBeTruthy();
    const resolver = components
      ? (pasResolver(components) as unknown as never)
      : undefined;
    const tsHtml = (
      compiler as unknown as {
        renderNode: (
          node: ElementNode,
          resolver?: unknown,
          depth?: number,
          token?: never,
          bridge?: boolean,
          state?: unknown
        ) => string;
      }
    ).renderNode(parsed.root!, resolver, 0, undefined, false, scope);

    const doc = components ? { scope, components } : scope;
    const stdin = `${source}\n\n\n${JSON.stringify(doc)}`;
    const out = JSON.parse(
      execFileSync(EXE, ["render"], { input: stdin, encoding: "utf-8" })
    ) as { ok: boolean; kind?: string; html?: string };
    if (!out.ok) {
      throw new Error(`kernel refused the fixture (${out.kind}) - the corpus is ahead of the slice: ${name}`);
    }
    expect(out.html, name).toBe(tsHtml);
  });
});
