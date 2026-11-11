import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { DevServer } from "@nova/web-engine";
import fs from "node:fs";
import path from "node:path";

let dir = "";
let server: DevServer;
let port = 0;
let mediaScript = "";

beforeAll(async () => {
  dir = path.join(process.cwd(), `tmp-lottie-${Date.now()}`);
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "nova.project.json"),
    JSON.stringify({ name: "Lottie", version: "0.1.0", schemaVersion: 1, entry: "src/index.nv" })
  );
  fs.writeFileSync(path.join(dir, "src", "index.nv"), 'component App { render { view { text(content: "hi") } } }\n');
  server = new DevServer();
  port = await server.start(path.join(dir, "src", "index.nv"), 0);
  const html = await (await fetch(`http://127.0.0.1:${port}/`)).text();
  const m = /<script id="__nova_media_runtime">([\s\S]*?)<\/script>/.exec(html);
  if (!m) throw new Error("media runtime script not served");
  mediaScript = m[1];
}, 30000);

afterAll(async () => {
  await server?.stop();
  if (dir && fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
});

interface FakeWindow {
  lottie?: { loadAnimation: (opts: any) => void };
  rive?: any;
  dispatched: Array<{ type: string; detail: any }>;
  [k: string]: any;
}

function fakeElement(attrs: Record<string, string>) {
  return {
    getAttribute: (n: string) => (n in attrs ? attrs[n] : null),
    appendChild: (c: any) => c,
  };
}

function evalMediaScript(win: FakeWindow, lottieEls: any[], riveEls: any[], createdScripts: any[]) {
  const documentStub: any = {
    readyState: "complete",
    head: { appendChild: (el: any) => createdScripts.push(el) },
    body: { appendChild: (el: any) => createdScripts.push(el) },
    createElement: (tag: string) => ({ tag, async: undefined, src: "", onload: null as any, onerror: null as any }),
    querySelectorAll: (sel: string) =>
      sel === "[data-nova-lottie]" ? lottieEls : sel === "[data-nova-rive]" ? riveEls : [],
    addEventListener: () => {},
  };
  const CustomEvent = function (this: any, type: string, opts?: { detail?: any }) {
    this.type = type;
    this.detail = opts && opts.detail;
  } as any;
  new Function("window", "document", "CustomEvent", mediaScript)(win, documentStub, CustomEvent);
}

describe("the Lottie/Rive media runtime (self-hosted vendor loader)", () => {
  it("loads no CDN — the vendor players come from /assets/vendor/", () => {
    expect(mediaScript).toContain('"/assets/vendor/" + kind + ".js"');
    expect(/https?:\/\//.test(mediaScript)).toBe(false);
    expect(mediaScript).toContain("data-nova-lottie");
    expect(mediaScript).toContain("data-nova-rive");
  });

  it("plays lottie animations through the vendored window.lottie", () => {
    const el = fakeElement({ "data-nova-lottie": "assets/hero.json", "data-nova-lottie-loop": "false" });
    const created: any[] = [];
    const win: FakeWindow = { dispatched: [] };
    win.dispatchEvent = (e: any) => win.dispatched.push({ type: e.type, detail: e.detail });
    evalMediaScript(win, [el], [], created);
    expect(created).toHaveLength(1);
    expect(created[0].src).toBe("/assets/vendor/lottie.js");
    const calls: any[] = [];
    win.lottie = { loadAnimation: (o: any) => calls.push(o) };
    created[0].onload();
    expect(calls).toHaveLength(1);
    expect(calls[0].container).toBe(el);
    expect(calls[0].path).toBe("assets/hero.json");
    expect(calls[0].loop).toBe(false);
    expect(calls[0].autoplay).toBe(true);
  });

  it("a missing vendor file dispatches nova:lottie-missing instead of failing silently", () => {
    const el = fakeElement({ "data-nova-lottie": "assets/hero.json" });
    const created: any[] = [];
    const win: FakeWindow = { dispatched: [] };
    win.dispatchEvent = (e: any) => win.dispatched.push({ type: e.type, detail: e.detail });
    evalMediaScript(win, [el], [], created);
    created[0].onerror();
    const ev = win.dispatched.find((e) => e.type === "nova:lottie-missing")!;
    expect(ev).toBeDefined();
    expect(ev.detail.src).toBe("/assets/vendor/lottie.js");
  });

  it("a rive element constructs a Rive player on a canvas it owns", () => {
    const el = fakeElement({ "data-nova-rive": "assets/idle.riv" });
    const created: any[] = [];
    const win: FakeWindow = { dispatched: [] };
    win.dispatchEvent = (e: any) => win.dispatched.push({ type: e.type, detail: e.detail });
    const rives: any[] = [];
    evalMediaScript(win, [], [el], created);
    expect(created).toHaveLength(1);
    expect(created[0].src).toBe("/assets/vendor/rive.js");
    win.rive = {
      Fit: { Cover: "cover" },
      Layout: function (this: any, o: any) {
        this.o = o;
      },
      Rive: function (this: any, o: any) {
        rives.push(o);
      },
    };
    created[0].onload();
    expect(rives).toHaveLength(1);
    expect(rives[0].src).toBe("assets/idle.riv");
    expect(rives[0].autoplay).toBe(true);
  });

  it("pages without media elements never inject a vendor script", () => {
    const created: any[] = [];
    const win: FakeWindow = { dispatched: [] };
    win.dispatchEvent = (e: any) => win.dispatched.push({ type: e.type, detail: e.detail });
    evalMediaScript(win, [], [], created);
    expect(created).toHaveLength(0);
  });
});
