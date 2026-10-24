import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { Tokenizer, Parser, NOVA_ELEMENT_TAGS } from "@nova/language";
import {
  WebCompiler,
  DevServer,
  ProjectPipeline,
  collectIslandEntries,
  resolveIslandEntry,
} from "@nova/web-engine";

let dir = "";

function tmpProject(): string {
  const root = path.join(
    process.cwd(),
    `tmp-islands-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
  );
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.mkdirSync(path.join(root, "src", "islands"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "nova.project.json"),
    JSON.stringify({ name: "Islands", version: "0.1.0", schemaVersion: 1, entry: "src/index.nv" })
  );
  fs.writeFileSync(path.join(root, "src", "index.nv"), 'component App { render { view { text(content: "hi") } } }');
  return root;
}

function parse(src: string) {
  return new Parser(new Tokenizer(src).tokenize(), "App.nv", 1, 1).parse();
}

/** A standalone island module with a marker string minification keeps. */
function writeIsland(entry: string, marker: string): string {
  fs.writeFileSync(
    entry,
    `export function mount(api: unknown) {\n  document.title = "${marker}";\n}`
  );
  return entry;
}

beforeEach(() => {
  dir = tmpProject();
});

afterEach(() => {
  if (dir && fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("F-82: the widget element", () => {
  it("is in the element catalog as a div", () => {
    expect(NOVA_ELEMENT_TAGS.has("widget")).toBe(true);
  });

  it("renders a mount point with the entry and props in data attributes", () => {
    const compiler = new WebCompiler();
    const html = compiler.compileToHtml(
      parse(
        'component App { render { view { widget(src: "src/islands/counter.ts", props: "{\\"n\\":3}") { text(content: "Loading...") } } } }'
      ).root!,
      { enableReactivity: false } as never
    );
    expect(html).toContain('data-nova-widget-src="src/islands/counter.ts"');
    expect(html).toContain('data-nova-widget-props="{&quot;n&quot;:3}"');
    expect(html).toContain("Loading...");
    // The source attributes never leak through as plain ones.
    expect(html).not.toMatch(/\ssrc="src\/islands/);
    expect(html).not.toMatch(/\sprops=/);
  });

  it("carries the islands runtime with the state bridge", () => {
    const compiler = new WebCompiler();
    const html = compiler.compileToHtml(
      parse(
        'component App { render { view { widget(src: "src/islands/counter.ts") {} } } }'
      ).root!,
      { enableReactivity: false } as never
    );
    expect(html).toContain("__nova_islands_runtime");
    expect(html).toContain("setNovaState");
    expect(html).toContain("nova:state-changed");
    // A page without widgets gets no runtime.
    const plain = compiler.compileToHtml(parse('component App { render { view { text(content: "hi") } } }').root!, {
      enableReactivity: false,
    } as never);
    expect(plain).not.toContain("__nova_islands_runtime");
  });
});

describe("F-82: island entry resolution", () => {
  it("refuses URLs, path escapes and non-module entries", () => {
    expect(() => resolveIslandEntry(dir, "https://cdn.example.com/x.js")).toThrow(/project-relative/);
    expect(() => resolveIslandEntry(dir, "../outside.ts")).toThrow(/inside/);
    expect(() => resolveIslandEntry(dir, "src/keep/secret.txt")).toThrow(/module/);
    expect(() => resolveIslandEntry(dir, "/abs/path.ts")).toThrow(/inside/);
    expect(resolveIslandEntry(dir, "src/islands/counter.ts")).toBe(
      path.resolve(dir, "src", "islands", "counter.ts")
    );
  });

  it("collects the entries an HTML page references", () => {
    const entries = collectIslandEntries(
      '<div data-nova-widget-src="src/a.ts"></div><div data-nova-widget-src="src/a.ts"></div>' +
        '<div data-nova-widget-src="assets/bundle.js"></div>'
    );
    expect(entries.map((e) => e.entry)).toEqual(["src/a.ts", "assets/bundle.js"]);
  });
});

describe("F-82: the dev server bundles the islands", () => {
  it("rewrites the entries to stored bundles and serves them", async () => {
    writeIsland(path.join(dir, "src", "islands", "counter.ts"), "island-counter-ready");
    fs.writeFileSync(
      path.join(dir, "src", "index.nv"),
      'component App { render { view { widget(src: "src/islands/counter.ts") { text(content: "Loading...") } } } }'
    );
    const server = new DevServer();
    const port = await server.start(path.join(dir, "src", "index.nv"), 0);
    try {
      const res = await fetch(`http://127.0.0.1:${port}/`);
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain("__nova_islands_runtime");
      const match = /data-nova-widget-src="(assets\/bundles\/counter-[0-9a-f]{12}\.js)"/.exec(html);
      expect(match).not.toBeNull();
      expect(html).not.toContain('data-nova-widget-src="src/islands/counter.ts"');

      const bundle = await fetch(`http://127.0.0.1:${port}/${match![1]}`);
      expect(bundle.status).toBe(200);
      expect(await bundle.text()).toContain("island-counter-ready");

      // A repeat compile serves the same bundle path (content hash dedupe).
      const again = await (await fetch(`http://127.0.0.1:${port}/`)).text();
      expect(again).toContain(match![1]);
    } finally {
      await server.stop();
    }
  });

  it("keeps the fallback children while bundling the element children intact", async () => {
    writeIsland(path.join(dir, "src", "islands", "plain.ts"), "island-plain-ready");
    fs.writeFileSync(
      path.join(dir, "src", "index.nv"),
      'component App { render { view { widget(src: "src/islands/plain.ts", props: "{}") { text(content: "loading fallback") } } } }'
    );
    const server = new DevServer();
    const port = await server.start(path.join(dir, "src", "index.nv"), 0);
    try {
      const html = await (await fetch(`http://127.0.0.1:${port}/`)).text();
      expect(html).toContain("loading fallback");
      expect(html).toContain('data-nova-widget-props="{}"');
      expect(/assets\/bundles\/plain-[0-9a-f]{12}\.js/.test(html)).toBe(true);
    } finally {
      await server.stop();
    }
  });
});

describe("F-84: the stylesheet element", () => {
  it("renders a stylesheet link with the raw entry, not a plain src", () => {
    const compiler = new WebCompiler();
    const html = compiler.compileToHtml(
      parse('component App { render { view { stylesheet(src: "src/styles/theme.css") } } }').root!,
      { enableReactivity: false } as never
    );
    expect(html).toContain('<link rel="stylesheet" href="src/styles/theme.css" data-nova-css-src="src/styles/theme.css" />');
    expect(html).not.toMatch(/\ssrc="src\/styles/);
  });

  it("bundles the sheet for the dev preview and serves it", async () => {
    fs.mkdirSync(path.join(dir, "src", "styles"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "src", "styles", "theme.css"),
      'body { color: #1e293b; }\nbutton { padding: 0.5rem 1rem; border-radius: 6px; }'
    );
    fs.writeFileSync(
      path.join(dir, "src", "index.nv"),
      'component App { render { view { stylesheet(src: "src/styles/theme.css") text(content: "hi") } } }'
    );
    const server = new DevServer();
    const port = await server.start(path.join(dir, "src", "index.nv"), 0);
    try {
      const html = await (await fetch(`http://127.0.0.1:${port}/`)).text();
      const match = /href="(assets\/bundles\/theme-[0-9a-f]{12}\.css)"/.exec(html);
      expect(match).not.toBeNull();
      expect(html).not.toContain('href="src/styles/theme.css"');
      const css = await fetch(`http://127.0.0.1:${port}/${match![1]}`);
      expect(css.status).toBe(200);
      expect(css.headers.get("content-type")).toContain("text/css");
      expect(await css.text()).toContain("#1e293b");
      // The linked sheet is the compiled, minified bundle.
      expect(await (await fetch(`http://127.0.0.1:${port}/${match![1]}`)).text()).toContain("padding");
    } finally {
      await server.stop();
    }
  });

  it("ships the bundled sheet inside the export artifact", async () => {
    fs.mkdirSync(path.join(dir, "src", "styles"), { recursive: true });
    fs.writeFileSync(path.join(dir, "src", "styles", "theme.css"), "body { color: #0f172a; }");
    fs.writeFileSync(
      path.join(dir, "src", "index.nv"),
      'component App { render { view { stylesheet(src: "src/styles/theme.css") text(content: "hi") } } }'
    );
    const result = await ProjectPipeline.exportAsync(dir, "dist", {});
    expect(result.success).toBe(true);
    const html = fs.readFileSync(path.join(dir, "dist", "index.html"), "utf8");
    const match = /href="(assets\/bundles\/theme-[0-9a-f]{12}\.css)"/.exec(html);
    expect(match).not.toBeNull();
    const bundlePath = path.join(dir, "dist", match![1]);
    expect(fs.existsSync(bundlePath)).toBe(true);
    expect(fs.readFileSync(bundlePath, "utf8")).toContain("#0f172a");
  });

  it("refuses non-CSS and external stylesheet sources the same way islands are", () => {
    expect(() => resolveIslandEntry(dir, "https://cdn.example.com/theme.css")).toThrow(/project-relative/);
    expect(() => resolveIslandEntry(dir, "src/styles/theme.scss")).toThrow(/module/);
    expect(resolveIslandEntry(dir, "src/styles/theme.css")).toBe(path.resolve(dir, "src", "styles", "theme.css"));
  });
});

describe("F-82: the export ships the islands", () => {
  it("writes the bundles into the artifact and rewrites the page", async () => {
    writeIsland(path.join(dir, "src", "islands", "counter.ts"), "island-export-ready");
    fs.writeFileSync(
      path.join(dir, "src", "index.nv"),
      'component App { render { view { widget(src: "src/islands/counter.ts") { text(content: "Loading...") } } } }'
    );
    const result = await ProjectPipeline.exportAsync(dir, "dist", {});
    expect(result.success).toBe(true);
    const html = fs.readFileSync(path.join(dir, "dist", "index.html"), "utf8");
    expect(html).toContain("__nova_islands_runtime");
    const match = /data-nova-widget-src="(assets\/bundles\/counter-[0-9a-f]{12}\.js)"/.exec(html);
    expect(match).not.toBeNull();
    const bundlePath = path.join(dir, "dist", match![1]);
    expect(fs.existsSync(bundlePath)).toBe(true);
    expect(fs.readFileSync(bundlePath, "utf8")).toContain("island-export-ready");
  });

  it("reports a broken island as a warning, not a failure", async () => {
    fs.writeFileSync(
      path.join(dir, "src", "index.nv"),
      'component App { render { view { widget(src: "src/islands/nope.ts") {} } } }'
    );
    const result = await ProjectPipeline.exportAsync(dir, "dist", {});
    expect(result.success).toBe(true);
    expect((result.warnings ?? []).some((w) => /Island bundling skipped/.test(w))).toBe(true);
  });
});
