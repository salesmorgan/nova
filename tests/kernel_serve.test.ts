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

/** The document-wrap corpus: sources the standalone dev server previews,
 * compiled by both ecosystems through the FULL `compileToHtml` shell (the
 * `wrapHtml` port). The TS options mirror the native server: live reload and
 * the studio bridge on, everything else default (dark theme, no manifest
 * tokens, no scripts/fonts/motion/replay). */
function corpus(): {
  name: string;
  source: string;
  live?: boolean;
  studio?: boolean;
  title?: string;
  options?: Record<string, unknown>;
}[] {
  return [
    { name: "minimal view", source: 'component App { render { view { text(content: "Hello") } } }' },
    { name: "no live reload", source: 'component App { render { view { text(content: "x") } } }', live: false },
    { name: "no studio bridge", source: 'component App { render { view { text(content: "x") } } }', studio: false },
    { name: "neither runtime", source: 'component App { render { view { text(content: "x") } } }', live: false, studio: false },
    {
      name: "dialog triggers its runtime",
      source: 'component App { render { dialog(id: "d1", title: "Hi", open: "true") { text(content: "body") } } }',
    },
    {
      name: "component kit page",
      source:
        'component App { render { view { card(title: "T", subtitle: "S", footer: "F") { field(label: "Email", help: "h", for: "email") { input(type: "email") } } stat(label: "L", value: "9") badge(tone: "danger", text: "err") } } }',
    },
    {
      name: "styles inline + escape",
      source:
        'component App { render { view(style_color: "red") { text(content: "a<b & c") link(href: "/docs", content: "Docs") } } }',
    },
    {
      name: "title with html metachars",
      source: 'component App { render { view { text(content: "t") } } }',
      title: '<"App" & \'x\'>',
    },
    {
      name: "widget triggers islands runtime",
      source:
        'component App { render { view { widget(src: "src/islands/gui.ts", hydration: "idle") } } }',
    },
    {
      name: "interpolation in document",
      source: 'component App { render { view { text(content: "Hello {name}!") } } }',
    },

    // --- reactivity: stores/state/contract over the full shell ---
    {
      name: "store with initial value",
      source: 'component App { render { view { text(content: "{count}") } } }',
      options: { stores: { count: { value: 5 } } },
    },
    {
      name: "loading store keeps the fetch shape",
      source: 'component App { render { view { text(content: "{orders}") } } }',
      options: { stores: { orders: { load: "/api/orders" } } },
    },
    {
      name: "stores + state merged in page scope",
      source: 'component App { render { view { text(content: "{count} for {user}") } } }',
      options: { stores: { count: { value: 5 } }, state: { user: "Ada" } },
    },
    {
      name: "state alone triggers reactivity",
      source: 'component App { render { view { text(content: "hi {user}") } } }',
      options: { state: { user: "Ada" } },
    },
    {
      name: "contract + loads + realtime embed as null-safe JSON",
      source: 'component App { render { view { text(content: "x") } } }',
      options: {
        stores: { stuff: { value: "a & <b>" } },
        contract: { version: 1, schemas: {} },
        realtime: { url: "/rt" },
        loads: { user: "/api/me" },
      },
    },
  ];
}

describe.skipIf(!kernelReady)("the kernel composes the full compileToHtml document byte-for-byte", () => {
  let compiler: WebCompiler;

  beforeAll(() => {
    compiler = new WebCompiler();
  });

  it.each(
    corpus().map(
      (f) =>
        [
          f.name,
          f.source,
          f.live ?? true,
          f.studio ?? true,
          f.title ?? "App.nv",
          f.options ?? null,
        ] as const
    )
  )("composes %s identically", (name, source, live, studio, title, options) => {
    const tokens = new Tokenizer(source).tokenize();
    const parsed = new Parser(tokens as never).parse() as unknown as {
      root: ElementNode | null;
      diagnostics: unknown[];
    };
    expect(parsed.root, `${name}: the TS parser must produce a root for the corpus`).toBeTruthy();
    const tsDoc = compiler.compileToHtml(parsed.root!, {
      title,
      enableLiveReload: live,
      enableStudioBridge: studio,
      ...(options ?? {}),
    } as never);

    const stdin = `${source}\n\n\n${JSON.stringify({
      title,
      enableLiveReload: live,
      enableStudioBridge: studio,
      ...(options ?? {}),
    })}`;
    const out = JSON.parse(
      execFileSync(EXE, ["document"], { input: stdin, encoding: "utf-8" })
    ) as { ok: boolean; kind?: string; doc?: string };
    if (!out.ok) {
      throw new Error(`kernel refused the fixture (${out.kind}) - the corpus is ahead of the slice: ${name}`);
    }
    expect(out.doc, name).toBe(tsDoc);
  });
});
