import { describe, it, expect, afterEach } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { ProdServer, renderSsrPage, WebCompiler } from "@nova/web-engine";
import { Parser, Tokenizer } from "@nova/language";

let servers: ProdServer[] = [];
const tmpDirs: string[] = [];

afterEach(async () => {
  for (const s of servers) await s.stop();
  servers = [];
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
  tmpDirs.length = 0;
});

function tmpDir(prefix: string): string {
  const dir = path.join(process.cwd(), `tmp-ssr-${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
  fs.mkdirSync(dir, { recursive: true });
  tmpDirs.push(dir);
  return dir;
}

function tmpExport(): string {
  const dir = tmpDir("export");
  fs.mkdirSync(path.join(dir, "assets"), { recursive: true });
  fs.writeFileSync(path.join(dir, "index.html"), "<html><body>static page</body></html>");
  return dir;
}

async function start(server: ProdServer, statics: { html: string }): Promise<number> {
  if (statics) fs.writeFileSync(path.join(server["root"], "index.html"), statics.html);
  const port = await server.start(0);
  servers.push(server);
  return port;
}

describe("F-11 v3: the streaming SSR server", () => {
  it("computes an SSR route at request time, streamed in chunks without content-length", async () => {
    const dir = tmpExport();
    const html = "<html><body>" + "x".repeat(50_000) + "</body></html>";
    let renders = 0;
    const server = new ProdServer(dir, {
      ssrRoutes: [
        {
          pattern: "/*",
          render: async () => {
            renders++;
            await new Promise((r) => setTimeout(r, 30));
            return html;
          },
        },
      ],
    });
    const port = await start(server, { html: "" });
    const res = await fetch(`http://127.0.0.1:${port}/`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-length")).toBeNull();
    expect(res.headers.get("content-type")).toContain("text/html");
    const body = await res.text();
    expect(body).toBe(html);
    expect(renders).toBe(1);
    fs.unlinkSync(path.join(dir, "index.html"));
  });

  it("coalesces concurrent requests into one render", async () => {
    const dir = tmpExport();
    let renders = 0;
    const server = new ProdServer(dir, {
      ssrRoutes: [
        {
          pattern: "/",
          render: async () => {
            renders++;
            await new Promise((r) => setTimeout(r, 80));
            return "<html><body>once</body></html>";
          },
        },
      ],
    });
    const port = await start(server, { html: "" });
    const responses = await Promise.all([fetch(`http://127.0.0.1:${port}/`), fetch(`http://127.0.0.1:${port}/`), fetch(`http://127.0.0.1:${port}/`)]);
    expect(renders).toBe(1);
    for (const r of responses) expect((await r.text())).toBe("<html><body>once</body></html>");
    fs.unlinkSync(path.join(dir, "index.html"));
  });

  it("answers 304 on If-None-Match with the SSR etag", async () => {
    const dir = tmpExport();
    const server = new ProdServer(dir, {
      ssrRoutes: [{ pattern: "/", render: async () => "<html><body>etag me</body></html>" }],
    });
    const port = await start(server, { html: "" });
    const first = await fetch(`http://127.0.0.1:${port}/`);
    expect(first.status).toBe(200);
    const etag = first.headers.get("etag");
    expect(etag).toBeTruthy();
    const again = await fetch(`http://127.0.0.1:${port}/`, {
      headers: { "If-None-Match": etag! },
    });
    expect(again.status).toBe(304);
    fs.unlinkSync(path.join(dir, "index.html"));
  });

  it("a render failure becomes a 500, not a crash", async () => {
    const dir = tmpExport();
    const server = new ProdServer(dir, {
      ssrRoutes: [{ pattern: "/", render: async () => { throw new Error("boom"); } }],
    });
    const port = await start(server, { html: "" });
    const res = await fetch(`http://127.0.0.1:${port}/`);
    expect(res.status).toBe(500);
    expect(await res.text()).toContain("SSR render failed");
    fs.unlinkSync(path.join(dir, "index.html"));
  });

  it("non-matching routes stay static (precedence)", async () => {
    const dir = tmpExport();
    const server = new ProdServer(dir, {
      ssrRoutes: [{ pattern: "/admin/*", render: async () => "<html><body>admin</body></html>" }],
    });
    const port = await start(server, { html: "<html><body>static page</body></html>" });
    const admin = await fetch(`http://127.0.0.1:${port}/admin/panel`);
    expect((await admin.text())).toContain("admin");
    const home = await fetch(`http://127.0.0.1:${port}/`);
    expect(home.status).toBe(200);
    expect(await home.text()).toContain("static page");
  });
});

describe("F-11 v3: renderSsrPage (compile + islands at request time)", () => {
  it("runs the pipeline and bundles the islands into the page", async () => {
    const dir = tmpDir("render");
    fs.mkdirSync(path.join(dir, "src", "islands"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "src", "islands", "counter.ts"),
      'export default function mount(api: { root: HTMLElement }): void { api.root.textContent = "counted"; }'
    );
    fs.writeFileSync(
      path.join(dir, "nova.project.json"),
      JSON.stringify({ name: "Ssr", version: "0.1.0", schemaVersion: 1, entry: "src/index.nv" })
    );
    fs.writeFileSync(
      path.join(dir, "src", "index.nv"),
      'component App { render { view { widget(src: "src/islands/counter.ts") { text(content: "fallback") } } } }'
    );
    const html = await renderSsrPage(dir);
    expect(html).toContain("data-nova-widget-src");
    expect(html).toMatch(/assets\/bundles\/counter-[0-9a-f]{12}\.js/);
    // The islands runtime ships in the SSR page too.
    expect(html).toContain("__nova_islands_runtime");
  });
});

function parse(src: string) {
  return new Parser(new Tokenizer(src).tokenize(), "App.nv", 1, 1).parse();
}
