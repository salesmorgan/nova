import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { DevServer, STUDIO_COMPONENT_LIBRARY } from "@nova/web-engine";
import { Tokenizer, Parser } from "@nova/language";
import * as fs from "node:fs";
import * as path from "node:path";

let dir = "";
let server: DevServer;
let PORT = 0;

function makeProject(): string {
  const root = path.join(process.cwd(), `tmp-lib-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "nova.project.json"),
    JSON.stringify({ name: "Lib", version: "0.1.0", schemaVersion: 1, entry: "src/index.nv" }, null, 2)
  );
  fs.writeFileSync(path.join(root, "src", "index.nv"), 'component App { render { view { text(content: "hi") } } }');
  return root;
}

beforeEach(async () => {
  dir = makeProject();
  server = new DevServer();
  PORT = await server.start(path.join(dir, "src", "index.nv"), 0);
});

afterEach(async () => {
  await server.stop();
  if (dir && fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("The component library snippets", () => {
  it("is non-empty", () => {
    const names = Object.keys(STUDIO_COMPONENT_LIBRARY);
    expect(names.length).toBeGreaterThanOrEqual(6);
    expect(names).toContain("Hero section");
  });

  it("parses every snippet clean through the bare auto-entry", () => {
    for (const [name, source] of Object.entries(STUDIO_COMPONENT_LIBRARY)) {
      const result = new Parser(new Tokenizer(source).tokenize(), `library:${name}.nv`).parse();
      const errors = result.diagnostics.filter((d) => d.severity === "error");
      expect(errors, `snippet '${name}' must parse clean`).toEqual([]);
      expect(result.root).toBeTruthy();
    }
  });

  it("gives every snippet a usable root element", () => {
    for (const [name, source] of Object.entries(STUDIO_COMPONENT_LIBRARY)) {
      const result = new Parser(new Tokenizer(source).tokenize(), `library:${name}.nv`).parse();
      const root: any = result.root;
      expect(root.tag || root.type, `snippet '${name}' root`).toBeTruthy();
    }
  });
});

describe("Studio API: /__nova_api/snippets", () => {
  it("lists the library with categories", async () => {
    const res = await fetch(`http://127.0.0.1:${PORT}/__nova_api/snippets`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.success).toBe(true);
    const names = body.snippets.map((s: any) => s.name);
    expect(names).toContain("Hero section");
    expect(names).toContain("Contact form");
    const hero = body.snippets.find((s: any) => s.name === "Hero section");
    expect(hero.category).toBe("Marketing");
  });
});

describe("Studio API: /__nova_api/snippet", () => {
  it("returns a ready node tree for a known snippet", async () => {
    const res = await fetch(`http://127.0.0.1:${PORT}/__nova_api/snippet`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Hero section" }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.success).toBe(true);
    expect(body.node.id).toMatch(/^lib-/);
    expect((body.node.tag || body.node.type) + "").toMatch(/view|section|div/i);
    expect(body.node.children.length).toBeGreaterThanOrEqual(2);
  });

  it("generates fresh ids on every insert (no collisions)", async () => {
    const post = () =>
      fetch(`http://127.0.0.1:${PORT}/__nova_api/snippet`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Footer bar" }),
      }).then((r) => r.json());
    const a = (await post()) as any;
    const b = (await post()) as any;
    expect(a.node.id).not.toBe(b.node.id);
    // Nested ids stay unique too.
    const collect = (node: any, into: string[] = []): string[] => {
      into.push(node.id);
      for (const child of node.children || []) if (typeof child !== "string") collect(child, into);
      return into;
    };
    const aIds = collect(a.node);
    expect(new Set(aIds).size).toBe(aIds.length);
    expect(aIds.some((id: string) => id === b.node.id)).toBe(false);
  });

  it("refuses unknown snippets", async () => {
    const res = await fetch(`http://127.0.0.1:${PORT}/__nova_api/snippet`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Nope" }),
    });
    expect(res.status).toBe(404);
    const body = (await res.json()) as any;
    expect(body.success).toBe(false);
  });

  it("is not gated by the Studio capability (read-only)", async () => {
    server.enableCapabilityGating();
    const res = await fetch(`http://127.0.0.1:${PORT}/__nova_api/snippets`);
    expect(res.status).toBe(200);
  });
});

describe("Studio UI: the library panel", () => {
  it("ships the library markup and insertion code", async () => {
    const res = await fetch(`http://127.0.0.1:${PORT}/studio`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('id="library-grid"');
    expect(html).toContain('id="library-search"');
    expect(html).toContain("insertLibrarySnippet");
    expect(html).toContain("loadLibrary()");
  });
});
