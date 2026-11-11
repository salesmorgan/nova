import { describe, it, expect, beforeAll, afterAll } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { DevServer } from "@nova/web-engine";

let dir = "";
let server: DevServer;
let port = 0;
let liveReloadScript = "";

beforeAll(async () => {
  dir = path.join(process.cwd(), `tmp-flip-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "nova.project.json"),
    JSON.stringify({ name: "Flip", version: "0.1.0", schemaVersion: 1, entry: "src/index.nv" })
  );
  fs.writeFileSync(path.join(dir, "src", "index.nv"), 'component App { render { view { text(content: "hi") } } }');
  server = new DevServer();
  port = await server.start(path.join(dir, "src", "index.nv"), 0);
  const html = await (await fetch(`http://127.0.0.1:${port}/`)).text();
  const match = /<script id="__nova_live_reload">([\s\S]*?)<\/script>/.exec(html);
  if (!match) throw new Error("the live-reload script was not served");
  liveReloadScript = match[1];
});

afterAll(async () => {
  await server.stop();
  if (dir && fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
});

interface FlipElement {
  rect: { left: number; top: number };
  animateCalls: { frames: unknown; opts: unknown }[];
  getBoundingClientRect: () => { left: number; top: number };
  animate?: (frames: unknown, opts: unknown) => unknown;
}

function flipElement(x: number, y: number, withAnimate = true): FlipElement {
  const el: FlipElement = {
    rect: { left: x, top: y },
    animateCalls: [],
    getBoundingClientRect() {
      return { left: this.rect.left, top: this.rect.top };
    },
  };
  if (withAnimate) {
    el.animate = (frames, opts) => {
      el.animateCalls.push({ frames, opts });
      return { cancel: () => {} };
    };
  }
  return el;
}

function flipHarness(elements: FlipElement[]) {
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
  };
  const documentStub: Record<string, any> = {
    readyState: "complete",
    hidden: false,
    addEventListener: () => {},
    dispatchEvent: () => {},
    querySelector: () => null,
    querySelectorAll: (selector: string) => (selector === "[data-nova-flip]" ? elements : []),
    createElement: () => ({ setAttribute: () => {}, style: {} }),
  };
  try {
    new Function("window", "document", "fetch", "EventSource", liveReloadScript)(
      windowStub,
      documentStub,
      () => new Promise(() => {}),
      function (this: any) {
        this.addEventListener = () => {};
        this.close = () => {};
      }
    );
  } catch (err) {
    windowStub.__evalError = String(err);
  }
  return windowStub;
}

describe("the FLIP helper in the served live-reload runtime", () => {
  it("is exposed on the window next to the morph", () => {
    const window = flipHarness([]);
    if (window.__evalError) throw new Error(window.__evalError);
    expect(typeof window.__novaFlip).toBe("function");
  });

  it("animates a moved element from its old position", () => {
    const el = flipElement(0, 0);
    const window = flipHarness([el]);
    window.__novaFlip(() => {
      el.rect = { left: 40, top: 80 };
    });
    expect(el.animateCalls).toHaveLength(1);
    const frames = el.animateCalls[0].frames as { transform: string }[];
    expect(frames[0].transform).toBe("translate(-40px, -80px)");
    expect(frames[1].transform).toBe("translate(0px, 0px)");
  });

  it("leaves a stationary element alone", () => {
    const el = flipElement(10, 10);
    const window = flipHarness([el]);
    window.__novaFlip(() => {
      el.rect = { left: 10.4, top: 10.3 };
    });
    expect(el.animateCalls).toHaveLength(0);
  });

  it("skips an element that cannot animate", () => {
    const el = flipElement(0, 0, false);
    const window = flipHarness([el]);
    expect(() =>
      window.__novaFlip(() => {
        el.rect = { left: 30, top: 0 };
      })
    ).not.toThrow();
  });

  it("still mutates when nothing opted in", () => {
    const window = flipHarness([]);
    let mutated = false;
    window.__novaFlip(() => {
      mutated = true;
    });
    expect(mutated).toBe(true);
  });

  it("wraps the hot-reload morph in the FLIP helper", () => {
    expect(liveReloadScript).toContain("__novaFlip(function () { morphNode(document.body, next.body); })");
  });
});
