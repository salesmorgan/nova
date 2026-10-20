import { describe, it, expect } from "vitest";
import { Tokenizer, Parser } from "@nova/language";
import { WebCompiler, renderStudioHtml } from "@nova/web-engine";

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

function loadReactivity(script: string) {
  const win: any = {
    __nova_state: {},
    addEventListener() {},
    dispatchEvent() {},
    location: { origin: "http://localhost", href: "http://localhost/" },
    parent: undefined,
    open: () => true,
  };
  const doc = { querySelectorAll: () => [], addEventListener() {} };
  class CustomEventStub {
    constructor(public type: string, public init?: unknown) {}
  }
  const fn = new Function("window", "document", "CustomEvent", script);
  fn(win, doc, CustomEventStub);
  return win;
}

const SOURCE = `component App {
  state count = 0
  state isOnline = false
  render {
    view {
      text(content: "Count: {count}")
      button(label: "Add", onClick: "count += 1")
    }
  }
}`;

describe("rendered script validity (engineering invariant)", () => {
  it("emits syntactically valid inline scripts for the preview/export document", () => {
    const compiler = new WebCompiler();
    const html = compiler.compileToHtml(parse(SOURCE), {
      enableReactivity: true,
      state: { count: 0, isOnline: false },
    });

    const scripts = extractScripts(html);
    expect(scripts.length).toBeGreaterThan(0);
    for (const s of scripts) {
      expect(() => new Function(s.body)).not.toThrow();
    }
    expect(scripts.some((s) => s.attrs.includes("__nova_reactivity"))).toBe(true);
  });

  it("preserves action regexes so declarative actions actually evaluate", () => {
    const compiler = new WebCompiler();
    const html = compiler.compileToHtml(parse(SOURCE), {
      enableReactivity: true,
      state: { count: 3, isOnline: false },
    });

    const reactivity = extractScripts(html).find((s) => s.attrs.includes("__nova_reactivity"));
    expect(reactivity).toBeTruthy();

    const win = loadReactivity(reactivity!.body);
    const evalAction: (a: string) => boolean = win.__nova_eval_action;
    win.__nova_state = { count: 3, isOnline: false };

    expect(evalAction("count += 1")).toBe(true);
    expect(win.__nova_state.count).toBe(4);

    expect(evalAction("count++")).toBe(true);
    expect(win.__nova_state.count).toBe(5);

    expect(evalAction("isOnline = !isOnline")).toBe(true);
    expect(win.__nova_state.isOnline).toBe(true);

    expect(evalAction('name = "Nova"')).toBe(true);
    expect(win.__nova_state.name).toBe("Nova");

    expect(evalAction('navigate("/about")')).toBe(true);

    expect(evalAction('openUrl("https://example.com")')).toBe(true);

    expect(evalAction("evil()")).toBe(false);
  });

  it("emits syntactically valid bridge scripts for the preview document", () => {
    const compiler = new WebCompiler();
    const html = compiler.compileToHtml(parse(SOURCE), {
      enableReactivity: true,
      enableStudioBridge: true,
      state: { count: 0, isOnline: false },
    });

    const scripts = extractScripts(html);
    expect(scripts.some((s) => s.attrs.includes("__nova_studio_bridge"))).toBe(true);
    for (const s of scripts) {
      expect(() => new Function(s.body)).not.toThrow();
    }
  });

  it("emits syntactically valid inline scripts for the Studio shell", () => {
    const html = renderStudioHtml("App", "index.nv");
    const scripts = extractScripts(html);
    expect(scripts.length).toBeGreaterThan(0);
    for (const s of scripts) {
      expect(() => new Function(s.body)).not.toThrow();
    }
  });
});
