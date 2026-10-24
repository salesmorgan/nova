import * as fs from "node:fs";
import * as os from "node:os";
import * as nodePath from "node:path";
import { describe, it, expect } from "vitest";
import { Tokenizer, Parser } from "@nova/language";
import {
  WebCompiler,
  ProjectPipeline,
  initialStoreLoads,
  initialStoreValues,
} from "@nova/web-engine";
import { validateProjectManifest } from "@nova/project-model";

function rootOf(src: string) {
  const result = new Parser(new Tokenizer(src).tokenize(), "App.nv", 1, 1).parse();
  if (!result.root) throw new Error("expected a root element");
  return result.root;
}

function reactivityScript(html: string): string {
  const match = /<script id="__nova_reactivity">([\s\S]*?)<\/script>/.exec(html);
  if (!match) throw new Error("the reactivity script was not emitted");
  return match[1];
}

function runRuntime(html: string, elements: any[] = []) {
  const calls: string[] = [];
  const fetchStub = (url: string) => {
    calls.push(url);
    return Promise.resolve({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ total: 7 }),
    });
  };
  const windowStub: any = {
    __nova_state: {},
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {},
    postMessage() {},
    location: { origin: "http://localhost" },
    parent: undefined,
    AbortController,
    setTimeout,
    clearTimeout,
  };
  const documentStub: any = {
    readyState: "complete",
    addEventListener() {},
    dispatchEvent() {},
    querySelectorAll(selector: string) {
      return selector === "[data-nova-bind]" ? elements : [];
    },
    querySelector() {
      return null;
    },
  };
  class CustomEventStub {
    type: string;
    detail: any;
    constructor(type: string, init?: any) {
      this.type = type;
      this.detail = init && init.detail;
    }
  }
  new Function("window", "document", "fetch", "CustomEvent", reactivityScript(html))(
    windowStub,
    documentStub,
    fetchStub,
    CustomEventStub
  );
  return { window: windowStub, calls };
}

function fakeBinding(key: string, template: string) {
  const attrs: Record<string, string> = {
    "data-nova-bind": `content:${key}`,
    "data-nova-tmpl": template,
  };
  return {
    textContent: "",
    getAttribute(name: string) {
      return attrs[name] ?? null;
    },
    setAttribute(name: string, value: string) {
      attrs[name] = value;
    },
  };
}

async function withProject(
  manifest: Record<string, unknown>,
  files: Record<string, string>,
  run: (dir: string) => void | Promise<void>
) {
  const dir = fs.mkdtempSync(nodePath.join(os.tmpdir(), "nova-stores-"));
  try {
    fs.mkdirSync(nodePath.join(dir, "src"), { recursive: true });
    fs.writeFileSync(nodePath.join(dir, "nova.project.json"), JSON.stringify(manifest));
    for (const [file, source] of Object.entries(files)) {
      fs.writeFileSync(nodePath.join(dir, file), source);
    }
    await run(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe("the shared stores: the manifest", () => {
  it("accepts a store with a value and a store that loads", () => {
    const result = validateProjectManifest({
      name: "App",
      version: "0.1.0",
      schemaVersion: 1,
      entry: "src/index.nv",
      stores: {
        cartCount: { value: 0 },
        orders: { load: "/api/orders" },
      },
    });
    expect(result.valid).toBe(true);
    expect(result.manifest?.stores?.cartCount.value).toBe(0);
    expect(result.manifest?.stores?.orders.load).toBe("/api/orders");
    expect(result.diagnostics.some((d) => d.id === "diag-manifest-unknown-root-stores")).toBe(false);
  });

  it("rejects a store name that is not a template identifier", () => {
    const result = validateProjectManifest({
      name: "App",
      version: "0.1.0",
      schemaVersion: 1,
      entry: "src/index.nv",
      stores: { "cart-count": { value: 0 } },
    });
    expect(result.valid).toBe(false);
  });

  it("rejects a store name that would mutate an object prototype", () => {
    for (const name of ["__proto__", "constructor", "prototype"]) {
      const result = validateProjectManifest({
        name: "App",
        version: "0.1.0",
        schemaVersion: 1,
        entry: "src/index.nv",
        stores: { [name]: { value: 0 } },
      });
      expect(result.valid).toBe(false);
    }
  });

  it("rejects a store value that is not a primitive", () => {
    const result = validateProjectManifest({
      name: "App",
      version: "0.1.0",
      schemaVersion: 1,
      entry: "src/index.nv",
      stores: { cart: { value: [{ id: 1 }] } },
    });
    expect(result.valid).toBe(false);
  });

  it("rejects a store that loads from an empty URL", () => {
    const result = validateProjectManifest({
      name: "App",
      version: "0.1.0",
      schemaVersion: 1,
      entry: "src/index.nv",
      stores: { orders: { load: "  " } },
    });
    expect(result.valid).toBe(false);
  });
});

describe("the shared stores: the compiler", () => {
  it("puts a store in scope for every component", () => {
    const app = rootOf('component App { render { view { Child() } } }');
    const child = {
      id: "child-root",
      tag: "view",
      attributes: {},
      styles: {},
      children: [
        {
          id: "child-text",
          tag: "text",
          attributes: { content: "{cartCount}" },
          styles: {},
          children: [],
        },
      ],
    };
    const html = new WebCompiler().compileToHtml(app, {
      stores: { cartCount: { value: 4 } },
      componentResolver: (name) => (name === "Child" ? child : undefined),
    });
    expect(html).toContain(">4<");
  });

  it("emits the runtime for a page whose only reactive value is a store", () => {
    const html = new WebCompiler().compileToHtml(
      rootOf('component App { render { view { text(content: "{cartCount}") } } }'),
      { stores: { cartCount: { value: 2 } } }
    );
    expect(html).toContain('id="__nova_reactivity"');
    expect(html).toContain('"cartCount":2');
  });

  it("keeps the store's loading state and teaches the runtime what to fetch", () => {
    const stores = { orders: { load: "/api/orders" } };
    expect(initialStoreValues(stores as any).orders).toEqual({
      loading: true,
      data: null,
      error: null,
    });
    expect(initialStoreLoads(stores as any)).toEqual({ orders: "/api/orders" });

    const html = new WebCompiler().compileToHtml(
      rootOf('component App { render { view { text(content: "{orders.loading}") } } }'),
      { stores: stores as any }
    );
    expect(reactivityScript(html)).toContain("/api/orders");
  });

  it("lets component state shadow a store with the same name", () => {
    const html = new WebCompiler().compileToHtml(
      rootOf('component App { render { view { text(content: "{cartCount}") } } }'),
      { state: { cartCount: 9 }, stores: { cartCount: { value: 2 } } }
    );
    const runtime = runRuntime(html);
    expect(runtime.window.__nova_state.cartCount).toBe(9);
  });
});

describe("the shared stores: the runtime", () => {
  it("fetches a loaded store and publishes the data", async () => {
    const html = new WebCompiler().compileToHtml(
      rootOf('component App { render { view { text(content: "{orders.loading}") } } }'),
      { stores: { orders: { load: "/api/orders" } } }
    );
    const binding = fakeBinding("orders.data.total", "{orders.data.total}");
    const runtime = runRuntime(html, [binding]);
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(runtime.calls).toContain("/api/orders");
    expect(runtime.window.__nova_state.orders.loading).toBe(false);
    expect(runtime.window.__nova_state.orders.data).toEqual({ total: 7 });
    expect(binding.textContent).toBe("7");
  });

  it("updates a bound element when an action changes a store", () => {
    const html = new WebCompiler().compileToHtml(
      rootOf('component App { render { view { text(content: "{cartCount}") } } }'),
      { stores: { cartCount: { value: 0 } } }
    );
    const binding = fakeBinding("cartCount", "{cartCount}");
    const runtime = runRuntime(html, [binding]);

    runtime.window.setNovaState("cartCount", 3, true);

    expect(runtime.window.__nova_state.cartCount).toBe(3);
    expect(binding.textContent).toBe("3");
  });
});

describe("the shared stores: the pipeline", () => {
  it("carries a store into the entry and every route template", async () => {
    await withProject(
      {
        name: "Stores",
        version: "0.1.0",
        schemaVersion: 1,
        entry: "src/Home.nv",
        routes: { "/": "src/Home.nv", "/about": "src/About.nv" },
        stores: { cartCount: { value: 8 }, orders: { load: "/api/orders" } },
      },
      {
        "src/Home.nv": 'component Home { render { view { text(content: "{cartCount}") } } }',
        "src/About.nv": 'component About { render { view { text(content: "{cartCount}") } } }',
      },
      (dir) => {
        const result = ProjectPipeline.runSync(dir);
        expect(result.success).toBe(true);
        const html = result.html || "";
        expect(html).toContain(">8<");
        expect(html).toMatch(/<template data-nova-route="\/about">[\s\S]*>8</);
        expect(html).toContain("/api/orders");
      }
    );
  });

  it("carries stores through the async pipeline", async () => {
    await withProject(
      {
        name: "StoresAsync",
        version: "0.1.0",
        schemaVersion: 1,
        entry: "src/Home.nv",
        stores: { cartCount: { value: 5 } },
      },
      {
        "src/Home.nv": 'component Home { render { view { text(content: "{cartCount}") } } }',
      },
      async (dir) => {
        const result = await ProjectPipeline.runAsync(dir);
        expect(result.success).toBe(true);
        expect(result.html || "").toContain(">5<");
      }
    );
  });
});
