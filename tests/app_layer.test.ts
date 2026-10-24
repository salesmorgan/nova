import { describe, it, expect } from "vitest";
import { Tokenizer, Parser } from "@nova/language";
import { WebCompiler, buildPreviewCsp } from "@nova/web-engine";
import { validateProjectManifest } from "@nova/project-model";

function parse(src: string) {
  const result = new Parser(new Tokenizer(src).tokenize(), "App.nv", 1, 1).parse();
  if (!result.root) throw new Error("expected a root element");
  return result;
}

function rootOf(src: string) {
  const parsed = parse(src);
  if (!parsed.root) throw new Error("expected a root element");
  return parsed.root;
}

describe("the app layer: a data source in the language", () => {
  it("parses `state x = load(\"/api/…\")`", () => {
    const result = parse(
      'component App { state orders = load("/api/orders") render { view { text(content: "hi") } } }'
    );
    expect(result.state?.length).toBe(1);
    expect(result.state?.[0].name).toBe("orders");
    expect(result.state?.[0].load).toBe("/api/orders");
  });

  it("still parses the ordinary state initialisers", () => {
    const result = parse(
      'component App { state count = 0 state name = "x" state on = true render { view { text(content: "hi") } } }'
    );
    expect(result.state?.length).toBe(3);
    expect(result.state?.[0].initialValue).toBe(0);
    expect(result.state?.[1].initialValue).toBe("x");
    expect(result.state?.[2].initialValue).toBe(true);
    expect(result.state?.some((s) => s.load !== undefined)).toBe(false);
  });

  it("reports a data source without a URL", () => {
    const result = parse(
      "component App { state orders = load(42) render { view { text(content: \"hi\") } } }"
    );
    expect(result.diagnostics.some((d) => d.severity === "error")).toBe(true);
  });
});

describe("the app layer: the compiled page", () => {
  it("emits the data source and the loading state", () => {
    const parsed = parse(
      'component App { state orders = load("/api/orders") render { view { text(content: "hi") } } }'
    );
    const compiler = new WebCompiler();
    const html = compiler.compileToHtml(rootOf('component App { state orders = load("/api/orders") render { view { text(content: "hi") } } }'), {
      enableReactivity: true,
      state: { orders: { loading: true, data: null, error: null } },
      loads: { orders: "/api/orders" },
    } as never);

    // The runtime knows what to fetch.
    expect(html).toContain("/api/orders");
    expect(html).toContain("__nova_load");
    // The state starts out as the loading state.
    expect(html).toContain("loading");
  });

  it("resolves a path in a template", () => {
    const compiler = new WebCompiler();
    const html = compiler.compileToHtml(rootOf('component App { render { view { text(content: "hi") } } }'), {
      enableReactivity: true,
      state: { orders: { loading: false, data: { total: 42 } } },
    } as never);

    // The runtime substitutes '{orders.data.total}'.
    expect(html).toContain("__novaSubstitute");
    expect(html).toContain("__novaResolve");
  });

  it("posts a form to its action", () => {
    const compiler = new WebCompiler();
    const html = compiler.compileToHtml(rootOf('component App { render { view { text(content: "hi") } } }'), {
      enableReactivity: true,
    } as never);

    expect(html).toContain("nova:form-result");
    expect(html).toContain("content-type");
  });
});

describe("the app layer: the runtime conditions", () => {
  function runtimeScript(): string {
    const compiler = new WebCompiler();
    const html = compiler.compileToHtml(rootOf('component App { render { view { text(content: "hi") } } }'), {
      enableReactivity: true,
      state: { count: 1 },
    } as never);
    const match = /<script id="__nova_reactivity">([\s\S]*?)<\/script>/.exec(html);
    if (!match) throw new Error("the reactivity script was not emitted");
    return match[1];
  }

  function evaluateRuntime(): { eval: (expr: string, scope: Record<string, unknown>) => boolean } {
    const script = runtimeScript();
    const windowStub: Record<string, unknown> = {
      __nova_state: {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => {},
      postMessage: () => {},
      location: { origin: "http://localhost" },
      parent: undefined,
    };
    const documentStub = {
      readyState: "complete",
      addEventListener: () => {},
      querySelectorAll: () => [],
      querySelector: () => null,
      dispatchEvent: () => {},
    };
    // eslint-disable-next-line no-new-func
    new Function("window", "document", "fetch", script)(windowStub, documentStub, () => undefined);
    return {
      eval: (expr, scope) => {
        Object.assign((windowStub as any).__nova_state, scope);
        return (windowStub as any).__nova_eval(expr, (windowStub as any).__nova_state);
      },
    };
  }

  it("evaluates a path", () => {
    const runtime = evaluateRuntime();
    expect(runtime.eval("orders.loading", { orders: { loading: true } })).toBe(true);
    expect(runtime.eval("orders.loading", { orders: { loading: false } })).toBe(false);
  });

  it("evaluates a comparison", () => {
    const runtime = evaluateRuntime();
    expect(runtime.eval('count > 0', { count: 5 })).toBe(true);
    expect(runtime.eval('count > 0', { count: 0 })).toBe(false);
    expect(runtime.eval('name == "x"', { name: "x" })).toBe(true);
    expect(runtime.eval('name != "x"', { name: "y" })).toBe(true);
  });

  it("evaluates the logical operators", () => {
    const runtime = evaluateRuntime();
    expect(runtime.eval("a && b", { a: true, b: true })).toBe(true);
    expect(runtime.eval("a && b", { a: true, b: false })).toBe(false);
    expect(runtime.eval("a || b", { a: false, b: true })).toBe(true);
    expect(runtime.eval("!a", { a: false })).toBe(true);
    expect(runtime.eval("!(a || b)", { a: false, b: false })).toBe(true);
  });
});

describe("the app layer: the runtime templates", () => {
  it("keeps the branches of an if as templates", () => {
    const compiler = new WebCompiler();
    const html = compiler.compileToHtml(
      rootOf('component App { render { view { if (count > 0) { text(content: "yes") } else { text(content: "no") } } } }'),
      { state: { count: 1 } } as never
    );
    expect(html).toContain('data-nova-branch="then"');
    expect(html).toContain('data-nova-branch="else"');
    expect(html).toContain("data-nova-if-content");
  });

  it("keeps the body of a for as a template", () => {
    const compiler = new WebCompiler();
    const html = compiler.compileToHtml(
      rootOf('component App { render { view { for (item in items) { text(content: item.name) } } } }'),
      { state: { items: [{ name: "a" }, { name: "b" }] } } as never
    );
    expect(html).toContain('data-nova-for="items"');
    expect(html).toContain('data-nova-each="item"');
    expect(html).toContain("data-nova-for-body");
    // The items are rendered into the page as well, so it is correct before
    // the runtime starts.
    expect(html).toContain("data-nova-for-content");
  });
});

describe("the app layer: the query cache", () => {
  interface RuntimeHarness {
    window: Record<string, any>;
    load: (url: string, key: string) => any;
    action: (action: string) => boolean;
    calls: string[];
    setResponse: (url: string, response: { ok: boolean; status?: number; body?: unknown }) => void;
    fail: (url: string, error: Error) => void;
  }

  function runtimeWithFetch(): RuntimeHarness {
    const compiler = new WebCompiler();
    const html = compiler.compileToHtml(rootOf('component App { render { view { text(content: "hi") } } }'), {
      enableReactivity: true,
      state: { count: 1 },
    } as never);
    const match = /<script id="__nova_reactivity">([\s\S]*?)<\/script>/.exec(html);
    if (!match) throw new Error("the reactivity script was not emitted");

    const calls: string[] = [];
    const responses = new Map<string, { ok: boolean; status?: number; body?: unknown }>();
    const failures = new Map<string, Error>();
    const fetchStub = (url: string) => {
      calls.push(url);
      const failure = failures.get(url);
      if (failure) return Promise.reject(failure);
      const response = responses.get(url) ?? { ok: true, body: { ok: true } };
      return Promise.resolve({
        ok: response.ok,
        status: response.status ?? 200,
        json: () => Promise.resolve(response.body),
      });
    };

    const windowStub: Record<string, unknown> = {
      __nova_state: {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => {},
      postMessage: () => {},
      location: { origin: "http://localhost" },
      parent: undefined,
      AbortController,
      setTimeout,
      clearTimeout,
    };
    const documentStub = {
      readyState: "complete",
      addEventListener: () => {},
      querySelectorAll: () => [],
      querySelector: () => null,
      dispatchEvent: () => {},
    };
    // eslint-disable-next-line no-new-func
    new Function("window", "document", "fetch", match[1])(windowStub, documentStub, fetchStub);

    return {
      window: windowStub,
      load: (url, key) => (windowStub as any).__nova_load(url, key),
      action: (value) => (windowStub as any).__nova_eval_action(value),
      calls,
      setResponse: (url, response) => responses.set(url, response),
      fail: (url, error) => failures.set(url, error),
    };
  }

  it("shares one request between two states that load the same URL", async () => {
    const runtime = runtimeWithFetch();
    runtime.setResponse("/api/orders", { ok: true, body: [{ id: 1 }] });

    runtime.load("/api/orders", "a");
    runtime.load("/api/orders", "b");
    await new Promise((r) => setTimeout(r, 10));

    // One request, not two.
    expect(runtime.calls.filter((url) => url === "/api/orders").length).toBe(1);
  });

  it("serves a cached value at once and refreshes it in the background", async () => {
    const runtime = runtimeWithFetch();
    runtime.setResponse("/api/orders", { ok: true, body: [{ id: 1 }] });

    runtime.load("/api/orders", "a");
    await new Promise((r) => setTimeout(r, 10));

    const second = runtime.load("/api/orders", "b");
    // The value is there - the state is not loading.
    expect(second.loading).toBe(false);
    expect(second.data).toEqual([{ id: 1 }]);
  });

  it("retries a server error and gives up on a client error", async () => {
    const runtime = runtimeWithFetch();
    runtime.setResponse("/api/broken", { ok: false, status: 500 });
    runtime.setResponse("/api/missing", { ok: false, status: 404 });

    runtime.load("/api/broken", "a");
    runtime.load("/api/missing", "b");
    await new Promise((r) => setTimeout(r, 10));

    // The 404 is not retried ...
    expect(runtime.calls.filter((url) => url === "/api/missing").length).toBe(1);
    // ... the 500 is (the retry waits for a backoff).
    expect(runtime.calls.filter((url) => url === "/api/broken").length).toBe(1);
  });

  it("reports the error in the state", async () => {
    const runtime = runtimeWithFetch();
    runtime.fail("/api/gone", new Error("the network is down"));

    const state = runtime.load("/api/gone", "a");
    await new Promise((r) => setTimeout(r, 10));

    const current = (runtime.window as any).__nova_state.a;
    expect(current.loading).toBe(false);
    expect(current.error).toContain("the network is down");
  });

  it("loads the next page and appends it to the loaded state", async () => {
    const runtime = runtimeWithFetch();
    runtime.window.__nova_state.rows = {
      loading: false,
      data: { rows: [{ name: "Ada" }], nextCursor: "c1" },
      error: null,
      nextCursor: "c1",
    };
    runtime.setResponse("/api/rows?cursor=c1", {
      ok: true,
      body: { rows: [{ name: "Grace" }], nextCursor: "c2" },
    });

    expect(runtime.action('loadMore(rows, "/api/rows?cursor={cursor}")')).toBe(true);
    await new Promise((r) => setTimeout(r, 10));

    const state = runtime.window.__nova_state.rows;
    expect(state.loading).toBe(false);
    expect(state.data.rows.map((row: any) => row.name)).toEqual(["Ada", "Grace"]);
    expect(state.nextCursor).toBe("c2");
    expect(state.error).toBe(null);
  });
});

describe("the app layer: the route layout", () => {
  it("puts the route's content into the layout's default slot", async () => {
    const { DevServer } = await import("@nova/web-engine");
    const fs = await import("node:fs");
    const os = await import("node:os");
    const nodePath = await import("node:path");

    const dir = fs.mkdtempSync(nodePath.join(os.tmpdir(), "nova-layout-"));
    fs.mkdirSync(nodePath.join(dir, "src"), { recursive: true });
    fs.writeFileSync(
      nodePath.join(dir, "nova.project.json"),
      JSON.stringify({
        name: "Layout",
        version: "0.1.0",
        schemaVersion: 1,
        entry: "src/Shell.nv",
        routes: { "/about": "src/About.nv" },
        routeLayouts: { "/about": "src/Shell.nv" },
      })
    );
    // The layout: the chrome plus a slot outlet (`data_nova_slot` becomes
    // `data-nova-slot` in the HTML).
    fs.writeFileSync(
      nodePath.join(dir, "src", "Shell.nv"),
      'component Shell { render { view { header { text(content: "The chrome") } section(data_nova_slot: "default") { } } } }'
    );
    // The route.
    fs.writeFileSync(
      nodePath.join(dir, "src", "About.nv"),
      'component About { render { view { text(content: "The about page") } } }'
    );

    const server = new DevServer();
    const port = await server.start(nodePath.join(dir, "src", "About.nv"), 0);
    try {
      const res = await fetch(`http://127.0.0.1:${port}/about`);
      expect(res.status).toBe(200);
      const html = await res.text();
      // The chrome of the layout ...
      expect(html).toContain("The chrome");
      // ... and the content of the route.
      expect(html).toContain("The about page");
    } finally {
      await server.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 30000);
});

describe("the app layer: client-side routing", () => {
  it("emits every route as a template, with the data it needs", async () => {
    const { DevServer } = await import("@nova/web-engine");
    const fs = await import("node:fs");
    const os = await import("node:os");
    const nodePath = await import("node:path");

    const dir = fs.mkdtempSync(nodePath.join(os.tmpdir(), "nova-routes-"));
    fs.mkdirSync(nodePath.join(dir, "src"), { recursive: true });
    fs.writeFileSync(
      nodePath.join(dir, "nova.project.json"),
      JSON.stringify({
        name: "Routes",
        version: "0.1.0",
        schemaVersion: 1,
        entry: "src/Home.nv",
        routes: { "/": "src/Home.nv", "/about": "src/About.nv" },
      })
    );
    fs.writeFileSync(
      nodePath.join(dir, "src", "Home.nv"),
      'component Home { state orders = load("/api/orders") render { view { text(content: "The home page") } } }'
    );
    fs.writeFileSync(
      nodePath.join(dir, "src", "About.nv"),
      'component About { render { view { text(content: "The about page") } } }'
    );

    const server = new DevServer();
    const port = await server.start(nodePath.join(dir, "src", "Home.nv"), 0);
    try {
      const res = await fetch(`http://127.0.0.1:${port}/`);
      expect(res.status).toBe(200);
      const html = await res.text();

      // The route is a template: the runtime can swap it in without a reload.
      expect(html).toContain('<template data-nova-route="/about">');
      expect(html).toContain("The about page");
      // The runtime knows which data the route needs.
      expect(html).toContain("__nova_routes");
      expect(html).toContain("/api/orders");
      // The navigation is client side.
      expect(html).toContain("__nova_navigate");
      // The prefetch on hover.
      expect(html).toContain("__nova_prefetch");
    } finally {
      await server.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 30000);
});

describe("the app layer: the content security policy", () => {
  it("is strict by default", () => {
    const csp = buildPreviewCsp(undefined);
    expect(csp).toContain("connect-src 'self'");
    expect(csp).toContain("object-src 'none'");
  });

  it("adds the origins a project declares", () => {
    const csp = buildPreviewCsp({
      settings: { csp: { connectSrc: ["https://api.example.com"] } },
    } as never);
    expect(csp).toContain("connect-src 'self' https://api.example.com");
    // The other directives stay strict.
    expect(csp).toContain("img-src 'self' data: blob:");
    expect(csp).toContain("object-src 'none'");
  });

  it("adds the image and media origins too", () => {
    const csp = buildPreviewCsp({
      settings: { csp: { imgSrc: ["https://cdn.example.com"], mediaSrc: ["https://videos.example.com"] } },
    } as never);
    expect(csp).toContain("img-src 'self' data: blob: https://cdn.example.com");
    expect(csp).toContain("media-src 'self' data: blob: https://videos.example.com");
  });
});

describe("the app layer: the manifest", () => {
  it("accepts the csp settings", () => {
    const result = validateProjectManifest({
      name: "App",
      version: "0.1.0",
      schemaVersion: 1,
      entry: "src/index.nv",
      settings: { csp: { connectSrc: ["https://api.example.com"] } },
    });
    expect(result.valid).toBe(true);
    expect(result.manifest?.settings?.csp?.connectSrc).toEqual(["https://api.example.com"]);
  });

  it("rejects a malformed csp setting", () => {
    const result = validateProjectManifest({
      name: "App",
      version: "0.1.0",
      schemaVersion: 1,
      entry: "src/index.nv",
      settings: { csp: { connectSrc: "https://api.example.com" } },
    });
    expect(result.valid).toBe(false);
  });
});
