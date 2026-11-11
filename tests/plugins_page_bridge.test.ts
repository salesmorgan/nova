import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { Tokenizer, Parser } from "@nova/language";
import { WebCompiler, DevServer, ProjectPipeline, collectUncoveredDataSources } from "@nova/web-engine";
import type { NovaContract } from "@nova/project-model";
import * as fs from "node:fs";
import * as path from "node:path";

function rootOf(src: string) {
  const result = new Parser(new Tokenizer(src).tokenize(), "App.nv", 1, 1).parse();
  if (!result.root) throw new Error("expected a root element");
  return result.root;
}

interface Harness {
  window: Record<string, any>;
  calls: { url: string; method?: string; body?: unknown }[];
  setResponse: (url: string, response: { ok: boolean; status?: number; body?: unknown }) => void;
}

/** The compiled reactivity script against a window stub, with a recording fetch. */
function pluginRuntimeHarness(): Harness {
  const compiler = new WebCompiler();
  const html = compiler.compileToHtml(rootOf('component App { render { view { text(content: "hi") } } }'), {
    enableReactivity: true,
    state: { count: 1 },
  } as never);
  const match = /<script id="__nova_reactivity">([\s\S]*?)<\/script>/.exec(html);
  if (!match) throw new Error("the reactivity script was not emitted");

  const calls: { url: string; method?: string; body?: unknown }[] = [];
  const responses = new Map<string, { ok: boolean; status?: number; body?: unknown }>();
  const fetchStub = (url: string, init?: { method?: string; body?: string }) => {
    calls.push({ url, method: init?.method, body: init?.body ? JSON.parse(init.body) : undefined });
    const response = responses.get(url) ?? { ok: true, body: { ok: true } };
    return Promise.resolve({
      ok: response.ok,
      status: response.status ?? 200,
      json: () => Promise.resolve(response.body),
      text: () => Promise.resolve(JSON.stringify(response.body)),
    });
  };

  const windowStub: Record<string, any> = {
    __nova_state: {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => true,
    postMessage: () => {},
    location: { origin: "http://localhost" },
    parent: undefined,
    AbortController,
    setTimeout,
    clearTimeout,
    navigator: { onLine: true },
    localStorage: undefined,
  };
  const documentStub = {
    readyState: "complete",
    addEventListener: () => {},
    querySelectorAll: () => [],
    querySelector: () => null,
    dispatchEvent: () => {},
  };
  const eventSourceStub = function (this: any, url: string) {
    this.url = url;
    this.addEventListener = () => {};
  };
  new Function("window", "document", "fetch", "EventSource", match[1])(
    windowStub,
    documentStub,
    fetchStub,
    eventSourceStub
  );
  return {
    window: windowStub,
    calls,
    setResponse: (url, response) => responses.set(url, response),
  };
}

const tick = () => new Promise((r) => setTimeout(r, 20));

describe("the plugin scheme in the compiled runtime", () => {
  it("routes load(\"plugin:pkg.op\") through the plugin call endpoint", async () => {
    const h = pluginRuntimeHarness();
    h.setResponse("/__nova_api/plugin/call", { ok: true, body: { success: true, value: { rows: 3 } } });
    h.window.__nova_load("plugin:acme-charts.ladder", "feeds");
    await tick();
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0].url).toBe("/__nova_api/plugin/call");
    expect(h.calls[0].method).toBe("POST");
    expect(h.calls[0].body).toEqual({ package: "acme-charts", operation: "ladder", args: {} });
    const state = h.window.__nova_state.feeds;
    expect(state.loading).toBe(false);
    expect(state.data).toEqual({ rows: 3 });
    expect(state.error).toBe(null);
  });

  it("keeps the @scope/package names intact", async () => {
    const h = pluginRuntimeHarness();
    h.setResponse("/__nova_api/plugin/call", { ok: true, body: { success: true, value: "ok" } });
    h.window.__nova_load("plugin:@scope/tool.ping", "beat");
    await tick();
    expect(h.calls[0].body).toEqual({ package: "@scope/tool", operation: "ping", args: {} });
  });

  it("turns a refused call into the state's error", async () => {
    const h = pluginRuntimeHarness();
    h.setResponse("/__nova_api/plugin/call", {
      ok: true,
      body: { success: false, error: "The operation 'x' is unknown." },
    });
    h.window.__nova_load("plugin:acme.x", "feeds");
    await tick();
    expect(h.window.__nova_state.feeds.loading).toBe(false);
    expect(h.window.__nova_state.feeds.data).toBe(null);
    expect(h.window.__nova_state.feeds.error).toContain("The operation 'x' is unknown.");
  });

  it("turns a failing HTTP status into the state's error without retrying", async () => {
    const h = pluginRuntimeHarness();
    h.setResponse("/__nova_api/plugin/call", { ok: false, status: 500, body: undefined });
    h.window.__nova_load("plugin:acme.x", "feeds");
    for (let i = 0; i < 3; i += 1) await tick();
    expect(h.calls).toHaveLength(1);
    expect(h.window.__nova_state.feeds.error).toContain("500");
  });

  it("refuses a loadMore on a plugin data source", () => {
    const h = pluginRuntimeHarness();
    h.window.__nova_state.feeds = { loading: false, data: { rows: [] }, error: null, nextCursor: 2 };
    expect(h.window.__nova_load_more("feeds", "plugin:acme.ladder")).toBe(false);
  });
});

describe("the compile-time contract check", () => {
  const CONTRACT: NovaContract = {
    version: 1,
    schemas: {},
    endpoints: {
      orders: { method: "GET", path: "/api/orders", response: { type: "object" } },
    },
  };

  it("does not demand a contract entry for a plugin data source", () => {
    const uncovered = collectUncoveredDataSources(CONTRACT, [
      { url: "plugin:acme-charts.ladder", uri: "App.nv" },
      { url: "/api/orders", uri: "App.nv" },
      { url: "/api/unknown", uri: "Other.nv" },
    ]);
    expect(uncovered).toEqual([{ url: "/api/unknown", uri: "Other.nv" }]);
  });

  it("warns about a plugin data source without a package.operation recipe", async () => {
    const dir = fs.mkdtempSync(path.join(process.cwd(), "tmp-plugin-recipe-"));
    try {
      fs.mkdirSync(path.join(dir, "src"), { recursive: true });
      fs.writeFileSync(
        path.join(dir, "nova.project.json"),
        JSON.stringify({ name: "Recipe", version: "0.1.0", schemaVersion: 1, entry: "src/index.nv" })
      );
      // The malformed sources never get written for this project, so run one
      // that does and assert the diagnostics.
      fs.writeFileSync(
        path.join(dir, "src", "index.nv"),
        [
          'component App {',
          '  state noDot = load("plugin:justop")',
          '  state emptyPkg = load("plugin:.op")',
          '  state emptyOp = load("plugin:pkg.")',
          '  state fine = load("plugin:pkg.op")',
          '  render { view { text(content: "hi") } }',
          '}',
        ].join("\n")
      );
      const withSources = ProjectPipeline.runSync(dir);
      const warnings = (withSources.diagnostics ?? []).filter(
        (d) => d.title === "Plugin data source is malformed"
      );
      expect(warnings).toHaveLength(3);
      expect(warnings.every((d) => d.severity === "warning")).toBe(true);
      expect(warnings.map((d) => d.primary?.uri).every((uri) => uri === "src/index.nv")).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// End-to-end: a real project with an installed plugin, compiled and driven by
// the DevServer, the page's runtime calling the live plugin.
// ---------------------------------------------------------------------------

let dir = "";
let server: DevServer;
let port = 0;

beforeEach(async () => {
  dir = path.join(process.cwd(), `tmp-plugin-page-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.cpSync(path.join(process.cwd(), "tests", "fixtures", "plugin-project", "node_modules"), path.join(dir, "node_modules"), {
    recursive: true,
  });
  fs.writeFileSync(
    path.join(dir, "nova.project.json"),
    JSON.stringify({ name: "PluginPage", version: "0.1.0", schemaVersion: 1, entry: "src/index.nv" })
  );
  fs.writeFileSync(
    path.join(dir, "nova.toml"),
    '[[permissions]]\npackage = "@nova/test-plugin"\ncapability = "fs:src/index.nv"\n'
  );
  fs.writeFileSync(
    path.join(dir, "src", "index.nv"),
    'component App {\n  state source = load("plugin:@nova/test-plugin.readTheSource")\n  render { view { text(content: "hi") } }\n}\n'
  );
  server = new DevServer();
  port = await server.start(path.join(dir, "src", "index.nv"), 0, "127.0.0.1", {
    resolveCapability: (pkg: string, capability: string) => pkg === "@nova/test-plugin" && capability === "fs:src/index.nv",
  });
});

afterEach(async () => {
  await server.stop();
  if (dir && fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("a page that loads from a plugin", () => {
  it("carries the plugin scheme and resolves it against the live server", async () => {
    const res = await fetch(`http://127.0.0.1:${port}/`);
    expect(res.status).toBe(200);
    const html = await res.text();
    // The scheme is seeded into the page untouched, so the runtime can act on it.
    expect(html).toContain('plugin:@nova/test-plugin.readTheSource');

    const match = /<script id="__nova_reactivity">([\s\S]*?)<\/script>/.exec(html);
    expect(match).not.toBeNull();

    const calls: unknown[] = [];
    const windowStub: Record<string, any> = {
      __nova_state: {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => true,
      postMessage: () => {},
      location: { origin: `http://127.0.0.1:${port}` },
      parent: undefined,
      AbortController,
      setTimeout,
      clearTimeout,
      navigator: { onLine: true },
    };
    const fetchStub = (url: string, opts: any) => {
      calls.push(url);
      return fetch(`http://127.0.0.1:${port}${url}`, opts);
    };
    const documentStub = {
      readyState: "complete",
      addEventListener: () => {},
      querySelectorAll: () => [],
      querySelector: () => null,
      dispatchEvent: () => {},
    };
    new Function("window", "document", "fetch", "EventSource", match![1])(
      windowStub,
      documentStub,
      fetchStub,
      function (this: any) {
        this.addEventListener = () => {};
      }
    );

    windowStub.__nova_load("plugin:@nova/test-plugin.readTheSource", "source");
    for (let i = 0; i < 25; i += 1) {
      await new Promise((r) => setTimeout(r, 40));
      const state = windowStub.__nova_state.source;
      if (state && state.loading === false && (state.data !== null || state.error)) break;
    }
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((url) => url === "/__nova_api/plugin/call")).toBe(true);
    const value = windowStub.__nova_state.source;
    expect(value.error).toBe(null);
    expect(value.loading).toBe(false);
    // The plugin read the project file it was granted: the source Nova wrote
    // for the page, returned through the sandboxed worker.
    expect(String(value.data)).toContain("component App");
  }, 20000);
});
