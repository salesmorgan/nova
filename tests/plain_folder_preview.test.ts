import { describe, it, expect, beforeAll, afterAll } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DevServer } from "@nova/web-engine";

/**
 * The Browser window must open every kind of page a project has - a plain
 * folder (no `nova.project.json`) previews its own HTML/CSS/JS/JSON files
 * exactly as they are on disk, while Nova's visual features stay `.nv`-only.
 */
describe("plain folder preview (any tech stack)", () => {
  let dir: string;
  let server: DevServer;
  let base: string;

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "nova-plain-"));
    fs.mkdirSync(path.join(dir, "css"), { recursive: true });
    fs.mkdirSync(path.join(dir, "docs"), { recursive: true });
    fs.writeFileSync(path.join(dir, "index.html"), "<h1>HOME-PAGE</h1>");
    fs.writeFileSync(path.join(dir, "about.html"), "<h1>ABOUT-PAGE</h1>");
    fs.writeFileSync(path.join(dir, "css", "style.css"), "h1 { color: red; }");
    fs.writeFileSync(path.join(dir, "data.json"), JSON.stringify({ ok: true }));
    fs.writeFileSync(path.join(dir, "docs", "index.html"), "<h1>DOCS-INDEX</h1>");
    fs.writeFileSync(path.join(dir, ".env"), "SECRET=leak-me-not");
    server = new DevServer();
    const port = await server.start(dir, 0, "127.0.0.1", { bindAnyFolder: true });
    base = `http://127.0.0.1:${port}`;
  });

  afterAll(async () => {
    await server.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("serves the folder's own HTML pages, not the Nova app", async () => {
    const res = await fetch(`${base}/about.html`);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("ABOUT-PAGE");
  });

  it("serves CSS/JSON with the right content types", async () => {
    const css = await fetch(`${base}/css/style.css`);
    expect(css.headers.get("content-type")).toContain("text/css");
    const json = await fetch(`${base}/data.json`);
    expect(json.headers.get("content-type")).toContain("application/json");
    expect(await json.json()).toEqual({ ok: true });
  });

  it("serves a directory's index.html and an SPA fallback", async () => {
    expect(await (await fetch(`${base}/docs/`)).text()).toContain("DOCS-INDEX");
    expect(await (await fetch(`${base}/client/route`)).text()).toContain("HOME-PAGE");
  });

  it("never serves dotenv files or escapes the folder", async () => {
    expect(await (await fetch(`${base}/.env`)).text()).not.toContain("leak-me-not");
    expect(await (await fetch(`${base}/..%2f..%2fpackage.json`)).text()).not.toContain("devDependencies");
  });

  it("keeps the Studio and its API working", async () => {
    expect((await fetch(`${base}/__nova_api/status`)).ok).toBe(true);
    expect((await fetch(`${base}/__nova_studio`)).status).toBe(200);
  });
});
