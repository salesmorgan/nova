import { describe, it, expect } from "vitest";
import { Tokenizer, Parser } from "@nova/language";
import { WebCompiler } from "@nova/web-engine";

function parse(src: string) {
  const result = new Parser(new Tokenizer(src).tokenize(), "App.nv", 1, 1).parse();
  if (!result.root) throw new Error("expected a root element");
  return result.root;
}

function extractScripts(html: string): { attrs: string; body: string }[] {
  const re = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  const out: { attrs: string; body: string }[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    if (/\bsrc\s*=/.test(m[1] || "")) continue;
    out.push({ attrs: m[1] || "", body: m[2] });
  }
  return out;
}

const SOURCE = `component App {
  state email = "a@b.com"
  state agree = false
  render {
    form(onSubmit: "submitted = true") {
      input(type: "email", model: "email")
      input(type: "checkbox", model: "agree")
      select(model: "email") {
        option(content: "One")
      }
      button(label: "Send", onClick: "submit()")
    }
  }
}`;

describe("forms + data binding", () => {
  it("maps model/onSubmit attributes to data-nova-model / data-nova-submit", () => {
    const html = new WebCompiler().compileToHtml(parse(SOURCE), {
      enableReactivity: true,
      state: { email: "a@b.com", agree: false },
    });
    expect(html).toContain('data-nova-model="email"');
    expect(html).toContain('data-nova-model="agree"');
    expect(html).toContain('data-nova-submit="submitted = true"');
    expect(html).not.toMatch(/\smodel="email"/);
    expect(html).not.toMatch(/\sonSubmit="/);
  });

  it("keeps every emitted inline script syntactically valid", () => {
    const html = new WebCompiler().compileToHtml(parse(SOURCE), {
      enableReactivity: true,
      state: { email: "a@b.com", agree: false },
    });
    for (const s of extractScripts(html)) {
      expect(() => new Function(s.body)).not.toThrow();
    }
  });

  it("two-way binds a control value to state and back", () => {
    const html = new WebCompiler().compileToHtml(parse(SOURCE), {
      enableReactivity: true,
      state: { email: "a@b.com", agree: false },
    });
    const reactivity = extractScripts(html).find((s) => s.attrs.includes("__nova_reactivity"));
    expect(reactivity).toBeTruthy();

    const modelEls = [fakeControl("email", "email"), fakeControl("agree", "checkbox")];
    const winListeners: Record<string, Function[]> = {};
    const win: any = {
      __nova_state: {},
      addEventListener(t: string, cb: Function) {
        (winListeners[t] ||= []).push(cb);
      },
      dispatchEvent(ev: any) {
        (winListeners[ev.type] || []).forEach((cb) => cb(ev));
      },
      location: { origin: "http://localhost", href: "http://localhost/" },
      parent: undefined,
      open: () => true,
    };
    const doc: any = {
      readyState: "complete",
      querySelectorAll: (sel: string) => (sel === "[data-nova-model]" ? modelEls : []),
      addEventListener() {},
    };
    class CustomEventStub {
      type: string;
      detail: any;
      constructor(type: string, init?: any) {
        this.type = type;
        this.detail = init && init.detail;
      }
    }

    new Function("window", "document", "CustomEvent", reactivity!.body)(win, doc, CustomEventStub);

    // Server state -> control value on init.
    expect(modelEls[0].value).toBe("a@b.com");
    expect(modelEls[1].checked).toBe(false);

    // User edits -> state updates.
    modelEls[0].value = "new@b.com";
    modelEls[0].fire("input");
    expect(win.__nova_state.email).toBe("new@b.com");

    modelEls[1].checked = true;
    modelEls[1].fire("change");
    expect(win.__nova_state.agree).toBe(true);

    // External state set -> control updates.
    win.setNovaState("email", "pushed@b.com", true, "Studio Inspector");
    expect(modelEls[0].value).toBe("pushed@b.com");
  });

  it("binds a numeric control to a number", () => {
    const html = new WebCompiler().compileToHtml(parse(SOURCE), {
      enableReactivity: true,
      state: { email: "x", agree: false },
    });
    const reactivity = extractScripts(html).find((s) => s.attrs.includes("__nova_reactivity"))!.body;
    const el = fakeControl("qty", "number");
    const win: any = {
      __nova_state: {},
      addEventListener() {},
      dispatchEvent() {},
      location: { origin: "http://localhost" },
      parent: undefined,
      open: () => true,
    };
    const doc: any = {
      readyState: "complete",
      querySelectorAll: (sel: string) => (sel === "[data-nova-model]" ? [el] : []),
      addEventListener() {},
    };
    class CE {
      type: string;
      detail: any;
      constructor(t: string, i?: any) {
        this.type = t;
        this.detail = i && i.detail;
      }
    }
    new Function("window", "document", "CustomEvent", reactivity)(win, doc, CE);

    el.value = "42";
    el.fire("input");
    expect(win.__nova_state.qty).toBe(42);
  });
});

function fakeControl(key: string, type: string) {
  const attrs: Record<string, string> = { "data-nova-model": key };
  const listeners: Record<string, Function> = {};
  return {
    tagName: "INPUT",
    type,
    value: "",
    checked: false,
    getAttribute(k: string) {
      return attrs[k] ?? null;
    },
    setAttribute(k: string, v: string) {
      attrs[k] = v;
    },
    addEventListener(t: string, cb: Function) {
      listeners[t] = cb;
    },
    fire(t: string) {
      if (listeners[t]) listeners[t]();
    },
  };
}
