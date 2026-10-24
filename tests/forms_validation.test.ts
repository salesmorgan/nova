import { describe, it, expect } from "vitest";
import { Tokenizer, Parser } from "@nova/language";
import { WebCompiler } from "@nova/web-engine";

function rootOf(src: string) {
  const parsed = new Parser(new Tokenizer(src).tokenize(), "App.nv", 1, 1).parse();
  if (!parsed.root) throw new Error("expected a root element");
  return parsed.root;
}

function reactivityScript(html: string): string {
  const match = /<script id="__nova_reactivity">([\s\S]*?)<\/script>/.exec(html);
  if (!match) throw new Error("the reactivity script was not emitted");
  return match[1];
}

function dispatcherScript(html: string): string {
  const match = /<script[^>]*>\s*\/\/ Nova Declarative Action Dispatcher[^\n]*\n([\s\S]*?)<\/script>/.exec(html);
  if (!match) throw new Error("the action dispatcher script was not emitted");
  return match[1];
}

class CustomEventStub {
  type: string;
  detail: any;
  bubbles: boolean;
  constructor(type: string, init?: { detail?: any; bubbles?: boolean }) {
    this.type = type;
    this.detail = init && init.detail;
    this.bubbles = !!(init && init.bubbles);
  }
}

interface FakeResponse {
  ok: boolean;
  status: number;
  json?: () => Promise<any>;
  text?: () => Promise<string>;
}

function runRuntime(
  html: string,
  options: { state?: Record<string, any>; fetch?: (url: string, init?: any) => Promise<FakeResponse> } = {}
) {
  const documentListeners: Record<string, Function[]> = {};
  const windowListeners: Record<string, Function[]> = {};
  const events: CustomEventStub[] = [];
  const calls: Array<{ url: string; init?: any }> = [];

  const windowStub: any = {
    __nova_state: { ...(options.state || {}) },
    addEventListener(type: string, cb: Function) {
      (windowListeners[type] ||= []).push(cb);
    },
    dispatchEvent(event: CustomEventStub) {
      events.push(event);
      for (const cb of windowListeners[event.type] || []) cb(event);
      return true;
    },
    postMessage() {},
    location: { origin: "http://localhost", href: "http://localhost/" },
    parent: undefined,
    open: () => true,
    setTimeout,
    clearTimeout,
    AbortController,
  };

  const documentStub: any = {
    readyState: "complete",
    addEventListener(type: string, cb: Function) {
      (documentListeners[type] ||= []).push(cb);
    },
    querySelectorAll: () => [],
    querySelector: () => null,
    dispatchEvent() {},
  };

  const fetchStub = (url: string, init?: any) => {
    calls.push({ url, init });
    return options.fetch ? options.fetch(url, init) : Promise.resolve({ ok: true, status: 200 });
  };

  new Function("window", "document", "CustomEvent", "fetch", reactivityScript(html))(
    windowStub,
    documentStub,
    CustomEventStub,
    fetchStub
  );
  new Function("window", "document", "CustomEvent", "fetch", dispatcherScript(html))(
    windowStub,
    documentStub,
    CustomEventStub,
    fetchStub
  );

  return {
    window: windowStub,
    document: documentStub,
    events,
    calls,
    action: (value: string) => windowStub.__nova_eval_action(value),
    submit(form: any) {
      let prevented = false;
      for (const cb of documentListeners.submit || []) {
        cb({ target: form, preventDefault: () => (prevented = true) });
      }
      return prevented;
    },
    input(field: any) {
      for (const cb of documentListeners.input || []) cb({ target: field });
    },
  };
}

function compile(source: string, state: Record<string, any>) {
  return new WebCompiler().compileToHtml(rootOf(source), {
    enableReactivity: true,
    state,
  });
}

function fakeField(options: {
  name: string;
  type?: string;
  value?: string;
  valid?: boolean;
  message?: string;
}) {
  const attrs: Record<string, string> = {
    name: options.name,
  };
  if (options.type) attrs.type = options.type;
  const field: any = {
    id: attrs.name,
    type: options.type || "text",
    value: options.value || "",
    checked: false,
    disabled: false,
    valid: options.valid !== false,
    validationMessage: "",
    validity: {},
    focused: false,
    getAttribute(name: string) {
      return attrs[name] ?? null;
    },
    setAttribute(name: string, value: string) {
      attrs[name] = value;
    },
    removeAttribute(name: string) {
      delete attrs[name];
    },
    checkValidity() {
      if (this.valid) return true;
      this.validity = { valueMissing: true };
      this.validationMessage = options.message || "This field is required.";
      return false;
    },
    focus() {
      this.focused = true;
    },
  };
  return field;
}

function fakeForm(attrs: Record<string, string>, fields: any[]) {
  const own: Record<string, string> = { ...attrs };
  const form: any = {
    id: own.id || "",
    reported: 0,
    getAttribute(name: string) {
      return own[name] ?? null;
    },
    setAttribute(name: string, value: string) {
      own[name] = value;
    },
    querySelectorAll(selector: string) {
      return selector === "input, textarea, select" ? fields : [];
    },
    closest(selector: string) {
      if (selector === "form[action]") return own.action ? form : null;
      if (selector === "[data-nova-submit]") return own["data-nova-submit"] ? form : null;
      return null;
    },
    reportValidity() {
      this.reported++;
      return true;
    },
  };
  return form;
}

describe("form validation", () => {
  it("marks a form's validation state and blocks the request when a control is invalid", () => {
    const html = compile(
      `component App { render { form(action: "/api/save", validate: "errors") {
        input(name: "email", type: "email")
      } } }`,
      { errors: {} }
    );
    expect(html).toContain('data-nova-validate="errors"');
    expect(html).toContain("novalidate");
    expect(html).not.toMatch(/\svalidate="/);

    const field = fakeField({ name: "email", type: "email", valid: false });
    const form = fakeForm({ action: "/api/save", "data-nova-validate": "errors" }, [field]);
    const runtime = runRuntime(html, { state: { errors: {} } });

    const prevented = runtime.submit(form);

    expect(prevented).toBe(true);
    expect(runtime.window.__nova_state.errors).toEqual({ email: "This field is required." });
    expect(form.reported).toBe(1);
    expect(field.focused).toBe(true);
    expect(field.getAttribute("aria-invalid")).toBe("true");
    expect(runtime.calls).toHaveLength(0);
    expect(runtime.events.some((event) => event.type === "nova:form-invalid")).toBe(true);
  });

  it("clears the errors and posts the fields once every control is valid", async () => {
    const html = compile(
      `component App { render { form(action: "/api/save", validate: "errors") {
        input(name: "email", type: "email")
      } } }`,
      { errors: {} }
    );
    const field = fakeField({ name: "email", type: "email", value: "a@b.com" });
    const form = fakeForm({ action: "/api/save", "data-nova-validate": "errors" }, [field]);
    const runtime = runRuntime(html, {
      state: { errors: { email: "old" } },
      fetch: () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ saved: true }) }),
    });

    runtime.submit(form);
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(runtime.window.__nova_state.errors).toEqual({});
    expect(runtime.calls).toHaveLength(1);
    expect(runtime.calls[0].url).toBe("/api/save");
    expect(JSON.parse(runtime.calls[0].init.body)).toEqual({ email: "a@b.com" });
    expect(field.getAttribute("aria-invalid")).toBeNull();
  });

  it("revalidates on input, so the error clears as the author types", () => {
    const html = compile(
      `component App { render { form(action: "/api/save", validate: "errors") {
        input(name: "email")
      } } }`,
      { errors: {} }
    );
    const field = fakeField({ name: "email", valid: false });
    const form = fakeForm({ action: "/api/save", "data-nova-validate": "errors" }, [field]);
    field.closest = () => form;
    const runtime = runRuntime(html, { state: { errors: {} } });


    runtime.submit(form);
    expect(runtime.window.__nova_state.errors.email).toBe("This field is required.");

    field.valid = true;
    runtime.input(field);
    expect(runtime.window.__nova_state.errors).toEqual({});
  });
});

describe("optimistic updates", () => {
  it("changes the state first and rolls back when the server refuses the write", async () => {
    const html = compile(`component App { render { view { text(content: "hi") } } }`, { done: false });
    let resolveFetch: (response: FakeResponse) => void = () => {};
    const runtime = runRuntime(html, {
      state: { done: false },
      fetch: () =>
        new Promise<FakeResponse>((resolve) => {
          resolveFetch = resolve;
        }),
    });

    expect(runtime.action('optimistic(done, true, "/api/done")')).toBe(true);
    expect(runtime.window.__nova_state.done).toBe(true);
    expect(runtime.calls[0].url).toBe("/api/done");
    expect(JSON.parse(runtime.calls[0].init.body)).toBe(true);

    resolveFetch({ ok: false, status: 409, text: () => Promise.resolve('{"ok":false}') });
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(runtime.window.__nova_state.done).toBe(false);
    const rollback = runtime.events.find((event) => event.type === "nova:optimistic-rollback");
    expect(rollback?.detail.key).toBe("done");
    expect(rollback?.detail.value).toBe(false);
  });

  it("keeps the optimistic value when the server accepts it", async () => {
    const html = compile(`component App { render { view { text(content: "hi") } } }`, { done: false });
    const runtime = runRuntime(html, {
      state: { done: false },
      fetch: () => Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve('{"ok":true}') }),
    });

    runtime.action('optimistic(done, true, "/api/done")');
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(runtime.window.__nova_state.done).toBe(true);
    expect(runtime.events.some((event) => event.type === "nova:optimistic-commit")).toBe(true);
  });

  it("rejects an unsafe optimistic URL", () => {
    const html = compile(`component App { render { view { text(content: "hi") } } }`, { done: false });
    const runtime = runRuntime(html, { state: { done: false } });

    expect(runtime.action('optimistic(done, true, "javascript:alert(1)")')).toBe(false);
    expect(runtime.window.__nova_state.done).toBe(false);
    expect(runtime.calls).toHaveLength(0);
  });

  it("appends a form payload to an array state and restores it on refusal", async () => {
    const html = compile(
      `component App { render { form(action: "/api/items", optimistic: "items") {
        input(name: "title")
      } } }`,
      { items: [] }
    );
    expect(html).toContain('data-nova-optimistic="items"');

    const field = fakeField({ name: "title", value: "First" });
    const form = fakeForm({ action: "/api/items", "data-nova-optimistic": "items" }, [field]);
    let resolveFetch: (response: FakeResponse) => void = () => {};
    const runtime = runRuntime(html, {
      state: { items: [] },
      fetch: () =>
        new Promise<FakeResponse>((resolve) => {
          resolveFetch = resolve;
        }),
    });

    runtime.submit(form);
    expect(runtime.window.__nova_state.items).toEqual([{ title: "First" }]);

    resolveFetch({ ok: false, status: 422, json: () => Promise.resolve({ ok: false, error: "no" }) });
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(runtime.window.__nova_state.items).toEqual([]);
  });
});


