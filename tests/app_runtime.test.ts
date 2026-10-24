import { describe, it, expect } from "vitest";
import { Tokenizer, Parser } from "@nova/language";
import { WebCompiler } from "@nova/web-engine";

function rootOf(src: string) {
  const result = new Parser(new Tokenizer(src).tokenize(), "App.nv", 1, 1).parse();
  if (!result.root) throw new Error("expected a root element");
  return result.root;
}

function runtimeScript(html: string): string {
  const match = /<script id="__nova_reactivity">([\s\S]*?)<\/script>/.exec(html);
  if (!match) throw new Error("the reactivity script was not emitted");
  return match[1];
}

function loopBody(html: string): string {
  const match = /<template data-nova-for-body>([\s\S]*?)<\/template>/.exec(html);
  if (!match) throw new Error("the loop body template was not emitted");
  return match[1];
}

class FakeElement {
  attrs: Record<string, string>;
  lookup: Record<string, any>;
  textContent = "";
  private html = "";

  constructor(attrs: Record<string, string> = {}, lookup: Record<string, any> = {}) {
    this.attrs = attrs;
    this.lookup = lookup;
  }

  getAttribute(name: string) {
    return this.attrs[name] ?? null;
  }

  setAttribute(name: string, value: string) {
    this.attrs[name] = value;
  }

  hasAttribute(name: string) {
    return name in this.attrs;
  }

  querySelector(selector: string) {
    const value = this.lookup[selector];
    return typeof value === "function" ? value() : value ?? null;
  }

  querySelectorAll(selector: string) {
    const value = this.lookup[selector];
    if (typeof value === "function") return value();
    if (Array.isArray(value)) return value;
    return value ? [value] : [];
  }

  closest() {
    return null;
  }

  set innerHTML(value: string) {
    this.html = value;
    if (this.lookup["__onHtml"]) this.lookup["__onHtml"](value);
  }

  get innerHTML() {
    return this.html;
  }
}

function runRuntime(html: string, documentStub: Record<string, any>) {
  const windowStub: Record<string, any> = {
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
  class CustomEventStub {
    type: string;
    detail: any;
    constructor(type: string, init?: any) {
      this.type = type;
      this.detail = init && init.detail;
    }
  }
  new Function("window", "document", "fetch", "CustomEvent", runtimeScript(html))(
    windowStub,
    documentStub,
    () => new Promise(() => {}),
    CustomEventStub
  );
  return windowStub;
}

function documentWith(ifNodes: FakeElement[], loops: FakeElement[]) {
  return {
    readyState: "complete",
    addEventListener() {},
    dispatchEvent() {},
    querySelectorAll(selector: string) {
      if (selector === "[data-nova-if]") return ifNodes;
      if (selector === "[data-nova-for]") return loops;
      return [];
    },
    querySelector() {
      return null;
    },
    createElement() {
      return new FakeElement({}, {
        "[data-nova-if]": [],
        "[data-nova-for]": [],
        "[data-nova-bind]": [],
        "*": [],
      });
    },
  };
}

describe("the app layer: runtime state", () => {
  it("puts the stores in scope for a condition at build time", () => {
    const html = new WebCompiler().compileToHtml(
      rootOf(
        'component App { render { view { if (orders.loading) { text(content: "Loading") } else { text(content: "{orders.data.total}") } } } }'
      ),
      { stores: { orders: { load: "/api/orders" } } }
    );
    const active = /<div data-nova-if-content>([\s\S]*?)<\/div>/.exec(html);
    expect(active?.[1]).toContain("Loading");
    expect(html).toContain("{orders.data.total}");
  });

  it("switches a condition and refreshes the new branch", () => {
    const html = new WebCompiler().compileToHtml(
      rootOf(
        'component App { render { view { if (orders.loading) { text(content: "Loading") } else { text(content: "{orders.data.total}") } } } }'
      ),
      { stores: { orders: { load: "/api/orders" } } }
    );

    const template = `Loading`;
    let bindings: FakeElement[] = [];
    const binding = new FakeElement({
      "data-nova-bind": "content:orders.data.total",
      "data-nova-tmpl": "{orders.data.total}",
    });
    const content = new FakeElement({ "data-nova-branch": "then" }, {
      "[data-nova-bind]": () => bindings,
    });
    content.lookup["__onHtml"] = (value: string) => {
      bindings = value.includes("data-nova-bind") ? [binding] : [];
    };
    content.innerHTML = "Loading";
    const thenTemplate = new FakeElement({}, {});
    thenTemplate.innerHTML = template;
    const elseTemplate = new FakeElement({}, {});
    elseTemplate.innerHTML = `<span data-nova-bind="content:orders.data.total" data-nova-tmpl="{orders.data.total}">{orders.data.total}</span>`;
    const guard = new FakeElement(
      { "data-nova-if": "orders.loading" },
      {
        "[data-nova-if-content]": content,
        'template[data-nova-branch="then"]': thenTemplate,
        'template[data-nova-branch="else"]': elseTemplate,
      }
    );

    const windowStub = runRuntime(html, documentWith([guard], []));
    expect(content.innerHTML).toBe("Loading");

    windowStub.__nova_state.orders = { loading: false, data: { total: 42 }, error: null };
    windowStub.__nova_apply_parts();

    expect(content.getAttribute("data-nova-branch")).toBe("else");
    expect(binding.textContent).toBe("42");
  });

  it("keeps a loop body when the fetched collection starts empty", () => {
    const html = new WebCompiler().compileToHtml(
      rootOf('component App { render { view { for (row in orders.data.rows) { text(content: "{row.name}") } } } }'),
      { stores: { orders: { load: "/api/orders" } } }
    );
    expect(loopBody(html)).toContain("{row.name}");
  });

  it("renders fetched rows and escapes their values", () => {
    const html = new WebCompiler().compileToHtml(
      rootOf('component App { render { view { for (row in orders.data.rows) { text(content: "{row.name}") } } } }'),
      { stores: { orders: { load: "/api/orders" } } }
    );

    const content = new FakeElement({}, {});
    const body = new FakeElement({}, {});
    body.innerHTML = loopBody(html);
    const loop = new FakeElement(
      { "data-nova-for": "orders.data.rows", "data-nova-each": "row" },
      {
        "[data-nova-for-content]": content,
        "template[data-nova-for-body]": body,
      }
    );

    const windowStub = runRuntime(html, documentWith([], [loop]));
    windowStub.__nova_state.orders = {
      loading: false,
      data: { rows: [{ name: "Ada" }, { name: "<img src=x onerror=alert(1)>" }] },
      error: null,
    };
    windowStub.__nova_apply_parts();

    expect(content.innerHTML).toContain("Ada");
    expect(content.innerHTML).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(content.innerHTML).not.toContain("<img src=x");
  });
});
