import { describe, it, expect } from "vitest";
import { Tokenizer, Parser } from "@nova/language";
import { minifyHtml, sanitizeAttributeValue, WebCompiler, evaluateCondition, ProjectPipeline } from "@nova/web-engine";
import { ProjectGraph, ProjectDocument, ElementNode } from "@nova/project-model";
import * as fs from "node:fs";
import * as path from "node:path";
import * as vm from "node:vm";

function parse(src: string) {
  return new Parser(new Tokenizer(src).tokenize(), "regression.nv").parse();
}

function findByTag(node: any, tag: string): any {
  if (!node) return undefined;
  if (node.tag === tag) return node;
  for (const child of node.children || []) {
    if (typeof child === "string") continue;
    const found = findByTag(child, tag);
    if (found) return found;
  }
  return undefined;
}

describe("Regression: operator tokenization and condition reconstruction", () => {
  it("lexes multi-character comparison/logical operators as single OPERATOR tokens", () => {
    const tokens = new Tokenizer("a == b != c >= d <= e && f || g > h < i ! j").tokenize();
    const operators = tokens.filter((t) => t.type === "OPERATOR").map((t) => t.value);
    expect(operators).toEqual(["==", "!=", ">=", "<=", "&&", "||", ">", "<", "!"]);
    expect(tokens.some((t) => t.type === "ERROR")).toBe(false);
  });

  it("reconstructs an if-condition without splitting or stripping operators", () => {
    const result = parse(`component App { render { view { if (count == 3 && active || !flag) { text(content: "go") } } } }`);
    expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    const ifNode = findByTag(result.root, "if");
    expect(ifNode).toBeDefined();
    expect(ifNode.attributes.condition).toBe("count == 3 && active || ! flag");
  });

  it("preserves string literals inside conditions with round-trip escaping", () => {
    const result = parse(`component App { render { view { if (role == "admin") { text(content: "ok") } } } }`);
    expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    const ifNode = findByTag(result.root, "if");
    expect(ifNode).toBeDefined();
    expect(ifNode.attributes.condition).toBe('role == "admin"');
  });

  it("supports dotted member paths in conditions and for-loops", () => {
    const result = parse(
      `component App { render { view { if (user.role == "admin") { text(content: "ok") } for (item in user.items) { text(content: item) } } } }`
    );
    expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    const ifNode = findByTag(result.root, "if");
    expect(ifNode.attributes.condition).toBe('user.role == "admin"');
    const forNode = findByTag(result.root, "for");
    expect(forNode.attributes.in).toBe("user.items");
    expect(evaluateCondition(ifNode.attributes.condition, { user: { role: "admin" } })).toBe(true);
  });
});

describe("Regression: minifyHtml inline script/style safety", () => {
  it("does not let a collapsed // line comment swallow following code", () => {
    const html = `<script>\n// leading comment\nvar x = 1; // trailing comment\nvar y = 2;\n</script>`;
    const out = minifyHtml(html);
    expect(out).not.toContain("\n");
    expect(out).toContain("var x = 1;");
    expect(out).toContain("var y = 2;");
    expect(out).not.toContain("trailing comment");
  });

  it("does not treat // inside a string literal as a comment", () => {
    const html = `<script>const u = "http://example.com//path";</script>`;
    expect(minifyHtml(html)).toContain("http://example.com//path");
  });

  it("preserves regex literals and division without corrupting code", () => {
    const html = `<script>var re = /a\\/\\/b/; var q = 10 / 2 / 5; var y = 3;</script>`;
    const out = minifyHtml(html);
    expect(out).toContain("/a\\/\\/b/");
    expect(out).toContain("10 / 2 / 5");
    expect(out).toContain("var y = 3;");
  });

  it("treats a regex after a keyword as a regex, not division", () => {
    const html = `<script>function f() { return /a\\/\\/b/; } var y = 1;</script>`;
    const out = minifyHtml(html);
    expect(out).toContain("/a\\/\\/b/");
    expect(out).toContain("var y = 1;");
  });

  it("collapses <style> whitespace but preserves <pre> verbatim", () => {
    const html = `<pre>\n  line1\n  line2\n</pre><style>\n.x {\n  color: red;\n}\n</style>`;
    const out = minifyHtml(html);
    expect(out).toContain("<pre>\n  line1\n  line2\n</pre>");
    expect(out).toContain(".x { color: red; }");
  });
});

describe("Regression: URL attribute sanitization", () => {
  it("allows raster data:image/* but still disarms active-content data: URIs", () => {
    expect(sanitizeAttributeValue("src", "data:image/png;base64,AAAA")).toBe("data:image/png;base64,AAAA");
    expect(sanitizeAttributeValue("src", "data:image/jpeg;base64,AAAA")).toBe("data:image/jpeg;base64,AAAA");
    // SVG data URIs can execute script when framed, so they must be disarmed.
    expect(sanitizeAttributeValue("src", "data:image/svg+xml,<svg onload=alert(1)>")).toBe("#");
    expect(sanitizeAttributeValue("src", "data:text/html,<script>alert(1)</script>")).toBe("#");
    expect(sanitizeAttributeValue("src", "javascript:alert(1)")).toBe("#");
    expect(sanitizeAttributeValue("src", "vbscript:msgbox")).toBe("#");
  });

  it("compiles a data:image src through the full pipeline unchanged", () => {
    const compiler = new WebCompiler();
    const node = {
      id: "logo",
      tag: "view",
      attributes: { src: "data:image/png;base64,iVBORw0KGgo=" },
      styles: {},
      children: [],
    };
    const html = compiler.compileToHtml(node as any);
    expect(html).toContain("data:image/png;base64,iVBORw0KGgo=");
  });
});

describe("Regression: boolean expression evaluation (web-engine)", () => {
  const scope = { a: true, b: false, c: true, d: false, user: { role: "admin" }, count: 7 };

  it("evaluates comparisons, truthiness, and negation as before", () => {
    expect(evaluateCondition("a", scope)).toBe(true);
    expect(evaluateCondition("!b", scope)).toBe(true);
    expect(evaluateCondition("user.role == 'admin'", scope)).toBe(true);
    expect(evaluateCondition("count > 5", scope)).toBe(true);
    expect(evaluateCondition("undefinedVar", scope)).toBe(false);
  });

  it("evaluates parenthesized subexpressions", () => {
    expect(evaluateCondition("(a || b) && c", scope)).toBe(true);
    expect(evaluateCondition("(a && b) && c", scope)).toBe(false);
    expect(evaluateCondition("!(a && b)", scope)).toBe(true);
    expect(evaluateCondition("!(user.role == 'admin')", scope)).toBe(false);
    expect(evaluateCondition("((a && c) || (!c && d))", scope)).toBe(true);
  });

  it("respects && higher precedence than ||", () => {
    expect(evaluateCondition("b || a && c", scope)).toBe(true);
    expect(evaluateCondition("a || b && d", scope)).toBe(true);
    expect(evaluateCondition("(b || a) && d", scope)).toBe(false);
  });
});

describe("Regression: move-node semantics (project-model)", () => {
  function makeDoc() {
    return new ProjectDocument({
      uri: "move.nv",
      version: 1,
      root: {
        id: "root",
        tag: "view",
        attributes: {},
        styles: {},
        children: [
          {
            id: "a",
            tag: "view",
            attributes: {},
            styles: {},
            children: [{ id: "a1", tag: "text", attributes: {}, styles: {}, children: [] }],
          },
          { id: "b", tag: "view", attributes: {}, styles: {}, children: [] },
          { id: "c", tag: "view", attributes: {}, styles: {}, children: [] },
        ],
      } as ElementNode,
    });
  }
  const childIds = (doc: ProjectDocument, id: string) =>
    (doc as any).nodeIndex.get(id).children.map((n: any) => n.id);

  it("reorders to the end of the same parent and round-trips through undo/redo", () => {
    const doc = makeDoc();
    const res = doc.applyOperation({ id: "m1", type: "move-node", targetId: "a", newParentId: "root", newIndex: 2, timestamp: Date.now() } as any);
    expect(res.success).toBe(true);
    expect(childIds(doc, "root")).toEqual(["b", "c", "a"]);
    expect(doc.undo()).toBe(true);
    expect(childIds(doc, "root")).toEqual(["a", "b", "c"]);
    expect(doc.redo()).toBe(true);
    expect(childIds(doc, "root")).toEqual(["b", "c", "a"]);
  });

  it("moves across parents and restores on undo/redo", () => {
    const doc = makeDoc();
    const res = doc.applyOperation({ id: "m2", type: "move-node", targetId: "a1", newParentId: "b", newIndex: 0, timestamp: Date.now() } as any);
    expect(res.success).toBe(true);
    expect(childIds(doc, "a")).toEqual([]);
    expect(childIds(doc, "b")).toEqual(["a1"]);
    expect(doc.undo()).toBe(true);
    expect(childIds(doc, "a")).toEqual(["a1"]);
    expect(childIds(doc, "b")).toEqual([]);
    expect(doc.redo()).toBe(true);
    expect(childIds(doc, "a")).toEqual([]);
    expect(childIds(doc, "b")).toEqual(["a1"]);
  });

  it("appends when newIndex equals the destination length (cross-parent)", () => {
    const doc = makeDoc();
    doc.applyOperation({ id: "seed", type: "move-node", targetId: "c", newParentId: "b", newIndex: 0, timestamp: Date.now() } as any);
    const res = doc.applyOperation({ id: "m3", type: "move-node", targetId: "a", newParentId: "b", newIndex: 1, timestamp: Date.now() } as any);
    expect(res.success).toBe(true);
    expect(childIds(doc, "b")).toEqual(["c", "a"]);
  });

  it("rejects out-of-range destination indices", () => {
    const doc = makeDoc();
    expect(doc.applyOperation({ id: "bad1", type: "move-node", targetId: "a", newParentId: "root", newIndex: 3, timestamp: Date.now() } as any).success).toBe(false);
    expect(doc.applyOperation({ id: "bad2", type: "move-node", targetId: "a", newParentId: "root", newIndex: -1, timestamp: Date.now() } as any).success).toBe(false);
  });
});

describe("Regression: iterative cycle detection (project-model)", () => {
  it("handles a very deep acyclic dependency chain without stack overflow", () => {
    const graph = new ProjectGraph();
    const depth = 4000;
    for (let i = 0; i < depth; i++) {
      const children: ElementNode[] =
        i + 1 < depth ? [{ id: `c${i}`, tag: `C${i + 1}`, attributes: {}, styles: {}, children: [] }] : [];
      graph.registerComponent(`src/C${i}.nv`, `C${i}`, { id: `n${i}`, tag: "view", attributes: {}, styles: {}, children });
    }
    const val = graph.validateGraph();
    expect(val.diagnostics.some((d) => d.message.includes("Circular dependency"))).toBe(false);
  });

  it("detects a deep cycle without stack overflow", () => {
    const graph = new ProjectGraph();
    const depth = 4000;
    for (let i = 0; i < depth; i++) {
      const next = (i + 1) % depth;
      graph.registerComponent(`src/C${i}.nv`, `C${i}`, {
        id: `n${i}`,
        tag: "view",
        attributes: {},
        styles: {},
        children: [{ id: `c${i}`, tag: `C${next}`, attributes: {}, styles: {}, children: [] }],
      });
    }
    const val = graph.validateGraph();
    expect(val.valid).toBe(false);
    expect(val.diagnostics.some((d) => d.message.includes("Circular dependency"))).toBe(true);
  });
});

describe("Regression: minified export emits syntactically valid inline scripts", () => {
  it("exports a form page where every inline script parses", async () => {
    const dir = path.join(
      process.cwd(),
      `tmp-export-parse-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
    );
    fs.mkdirSync(path.join(dir, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "nova.project.json"),
      JSON.stringify({ name: "ParseCheck", version: "0.1.0", schemaVersion: 1, entry: "src/index.nv" })
    );
    fs.writeFileSync(
      path.join(dir, "src", "index.nv"),
      'component App { render { view { form(action: "https://api.example.com/orders", method: "post", result: "res") { input(name: "email") button(label: "Send") } } } }'
    );
    try {
      const result = await ProjectPipeline.exportAsync(dir, "dist", { minify: true });
      expect(result.success).toBe(true);

      const html = fs.readFileSync(path.join(dir, "dist", "index.html"), "utf-8");
      const scripts = [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
      expect(scripts.length).toBeGreaterThan(0);
      for (const code of scripts) {
        expect(() => new vm.Script(code), "inline script must parse: " + code.slice(0, 120)).not.toThrow();
      }

      // The form-post guard survived minification (a regex literal with
      // escaped slashes used to be eaten as a line comment, truncating the
      // script at `const isRemote = /^https?:/`).
      const forms = scripts.find((s) => s.includes("data-nova-submit"));
      expect(forms).toBeDefined();
      expect(forms).toContain("isRemote");
      expect(forms!.includes("/^https?:/ if")).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 60000);
});
