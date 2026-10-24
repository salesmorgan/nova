import { describe, it, expect } from "vitest";
import { Tokenizer, Parser } from "@nova/language";
import { WebCompiler } from "@nova/web-engine";
import type { NovaContract, NovaRealtimeConfig } from "@nova/project-model";

function rootOf(src: string) {
  const result = new Parser(new Tokenizer(src).tokenize(), "App.nv", 1, 1).parse();
  if (!result.root) throw new Error("expected a root element");
  return result.root;
}

const CONTRACT: NovaContract = {
  version: 1,
  schemas: {
    Order: {
      type: "object",
      required: ["id", "total"],
      properties: { id: { type: "number" }, total: { type: "number" } },
    },
  },
  endpoints: {
    orders: {
      method: "GET",
      path: "/api/orders",
      response: { type: "array", items: { $ref: "#/schemas/Order" } },
    },
  },
};

interface RuntimeHarness {
  window: Record<string, any>;
  calls: string[];
  setResponse: (url: string, response: { ok: boolean; status?: number; body?: unknown }) => void;
  fail: (url: string, error: Error) => void;
  events: { type: string; detail: any }[];
  setOnline: (online: boolean) => void;
  emit: (type: string, event?: unknown) => void;
  streams: { url: string; emit: (data: string) => void }[];
}

/**
 * The compiled reactivity script, run against a window stub: the same
 * harness the query-cache tests use.
 */
function runtimeWithFetch(options: {
  contract?: NovaContract;
  realtime?: NovaRealtimeConfig;
  online?: boolean;
} = {}): RuntimeHarness {
  const compiler = new WebCompiler();
  const html = compiler.compileToHtml(rootOf('component App { render { view { text(content: "hi") } } }'), {
    enableReactivity: true,
    state: { count: 1 },
    ...(options.contract !== undefined ? { contract: options.contract } : {}),
    ...(options.realtime !== undefined ? { realtime: options.realtime } : {}),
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
      text: () => Promise.resolve(JSON.stringify(response.body)),
    });
  };

  const events: { type: string; detail: any }[] = [];
  const listeners: Record<string, ((event: any) => void)[]> = {};
  const streams: { url: string; emit: (data: string) => void }[] = [];

  const windowStub: Record<string, any> = {
    __nova_state: {},
    addEventListener: (type: string, handler: (event: any) => void) => {
      listeners[type] = listeners[type] ?? [];
      listeners[type].push(handler);
    },
    removeEventListener: () => {},
    dispatchEvent: (event: any) => {
      events.push({ type: event.type, detail: event.detail });
      return true;
    },
    postMessage: () => {},
    location: { origin: "http://localhost" },
    parent: undefined,
    AbortController,
    setTimeout,
    clearTimeout,
    navigator: { onLine: options.online !== false },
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
    this.listeners = {} as Record<string, ((event: any) => void)[]>;
    this.addEventListener = (type: string, handler: (event: any) => void) => {
      this.listeners[type] = this.listeners[type] ?? [];
      this.listeners[type].push(handler);
    };
    streams.push({
      url,
      emit: (data: string) => {
        for (const handler of this.listeners["message"] ?? []) handler({ data });
      },
    });
  };
  // eslint-disable-next-line no-new-func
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
    fail: (url, error) => failures.set(url, error),
    events,
    setOnline: (online) => {
      windowStub.navigator.onLine = online;
    },
    emit: (type, event) => {
      for (const handler of listeners[type] ?? []) handler(event);
    },
    streams,
  };
}

const tick = () => new Promise((r) => setTimeout(r, 10));

describe("the data layer: response validation", () => {
  it("accepts a response that matches the contract", async () => {
    const runtime = runtimeWithFetch({ contract: CONTRACT });
    runtime.setResponse("/api/orders", { ok: true, body: [{ id: 1, total: 2 }] });
    runtime.window.__nova_load("/api/orders", "orders");
    await tick();

    const state = runtime.window.__nova_state.orders;
    expect(state.data).toEqual([{ id: 1, total: 2 }]);
    expect(state.contractViolation).toBeNull();
    expect(runtime.events.some((e) => e.type === "nova:contract-violation")).toBe(false);
  });

  it("reports a response that does not match the contract", async () => {
    const runtime = runtimeWithFetch({ contract: CONTRACT });
    runtime.setResponse("/api/orders", { ok: true, body: [{ id: 1, total: "two" }] });
    runtime.window.__nova_load("/api/orders", "orders");
    await tick();

    const state = runtime.window.__nova_state.orders;
    expect(state.contractViolation).not.toBeNull();
    expect(state.contractViolation.code).toBe("NOVA-RUN-6003");
    expect(state.contractViolation.message).toContain("total");

    const violation = runtime.events.find((e) => e.type === "nova:contract-violation");
    expect(violation).toBeDefined();
    expect(violation?.detail.url).toBe("/api/orders");
  });

  it("does not check a URL the contract does not cover", async () => {
    const runtime = runtimeWithFetch({ contract: CONTRACT });
    runtime.setResponse("/api/other", { ok: true, body: { anything: true } });
    runtime.window.__nova_load("/api/other", "other");
    await tick();

    expect(runtime.window.__nova_state.other.contractViolation).toBeNull();
  });

  it("matches an endpoint with a parameter", async () => {
    const contract: NovaContract = {
      version: 1,
      schemas: {},
      endpoints: { order: { method: "GET", path: "/api/orders/{id}", response: { type: "object" } } },
    };
    const runtime = runtimeWithFetch({ contract });
    runtime.setResponse("/api/orders/7", { ok: true, body: "not an object" });
    runtime.window.__nova_load("/api/orders/7", "order");
    await tick();

    expect(runtime.window.__nova_state.order.contractViolation).not.toBeNull();
  });
});

describe("the data layer: real-time invalidation", () => {
  it("refetches a query when an event invalidates it", async () => {
    const runtime = runtimeWithFetch({
      contract: CONTRACT,
      realtime: { streams: [{ url: "/api/events" }] },
    });
    runtime.setResponse("/api/orders", { ok: true, body: [{ id: 1, total: 2 }] });
    runtime.window.__nova_load("/api/orders", "orders");
    await tick();
    expect(runtime.calls.filter((u) => u === "/api/orders").length).toBe(1);

    runtime.streams[0]?.emit(JSON.stringify({ invalidate: ["/api/orders"] }));
    await tick();

    expect(runtime.calls.filter((u) => u === "/api/orders").length).toBe(2);
    const invalidated = runtime.events.find((e) => e.type === "nova:invalidated");
    expect(invalidated?.detail.urls).toEqual(["/api/orders"]);
  });

  it("invalidates the queries the stream names by default", async () => {
    const runtime = runtimeWithFetch({
      realtime: { streams: [{ url: "/api/events", invalidates: ["/api/orders"] }] },
    });
    runtime.setResponse("/api/orders", { ok: true, body: [] });
    runtime.window.__nova_load("/api/orders", "orders");
    await tick();

    runtime.streams[0]?.emit("{}");
    await tick();

    expect(runtime.calls.filter((u) => u === "/api/orders").length).toBe(2);
  });

  it("does nothing when an event names no query", async () => {
    const runtime = runtimeWithFetch({
      realtime: { streams: [{ url: "/api/events" }] },
    });
    runtime.setResponse("/api/orders", { ok: true, body: [] });
    runtime.window.__nova_load("/api/orders", "orders");
    await tick();

    runtime.streams[0]?.emit(JSON.stringify({ something: "else" }));
    await tick();

    expect(runtime.calls.filter((u) => u === "/api/orders").length).toBe(1);
  });

  it("opens the streams the project declares", () => {
    const runtime = runtimeWithFetch({
      realtime: { streams: [{ url: "/api/events" }, { url: "/api/other" }] },
    });
    expect(runtime.streams.map((s) => s.url)).toEqual(["/api/events", "/api/other"]);
  });
});

describe("the data layer: offline and queued writes", () => {
  it("queues a write while the browser is offline and sends it later", async () => {
    const runtime = runtimeWithFetch({ online: false });
    const queued: any[] = [];
    runtime.window.dispatchEvent = (event: any) => {
      queued.push(event);
      return true;
    };

    expect(runtime.window.__nova_eval_action('optimistic(saved, true, "/api/save")')).toBe(true);
    await tick();

    // The write did not leave the browser.
    expect(runtime.calls.filter((u) => u === "/api/save").length).toBe(0);
    const queuedEvent = queued.find((e) => e.type === "nova:write-queued");
    expect(queuedEvent).toBeDefined();
    expect(queuedEvent.detail.code).toBe("NOVA-RUN-6004");
    // The optimistic value stays: the write is pending, not refused.
    expect(runtime.window.__nova_state.saved).toBe(true);

    // The network comes back: the queue is flushed.
    runtime.setOnline(true);
    runtime.setResponse("/api/save", { ok: true, body: { ok: true } });
    runtime.emit("online");
    await tick();

    expect(runtime.calls.filter((u) => u === "/api/save").length).toBe(1);
  });

  it("queues a write that failed because the network is down", async () => {
    const runtime = runtimeWithFetch();
    runtime.fail("/api/save", new Error("the network is down"));
    runtime.window.__nova_eval_action('optimistic(saved, true, "/api/save")');
    await tick();

    const queued = runtime.events.find((e) => e.type === "nova:write-queued");
    expect(queued).toBeDefined();
    // The value is not rolled back: the write is queued, not refused.
    expect(runtime.window.__nova_state.saved).toBe(true);
    expect(runtime.events.some((e) => e.type === "nova:optimistic-rollback")).toBe(false);
  });

  it("rolls the write back when the server refuses it", async () => {
    const runtime = runtimeWithFetch();
    runtime.setResponse("/api/save", { ok: false, status: 409 });
    runtime.window.__nova_eval_action('optimistic(saved, true, "/api/save")');
    await tick();

    expect(runtime.events.some((e) => e.type === "nova:optimistic-rollback")).toBe(true);
    expect(runtime.events.some((e) => e.type === "nova:write-queued")).toBe(false);
  });
});
