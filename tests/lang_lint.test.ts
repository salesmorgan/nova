import { describe, it, expect } from "vitest";
import { Tokenizer, Parser, collectLintDiagnostics, DEFAULT_LINT_MAX_DEPTH } from "@nova/language";
import { DiagnosticCodes } from "@nova/diagnostics";
import type { ElementNode } from "@nova/project-model";

function parse(source: string) {
  return new Parser(new Tokenizer(source).tokenize(), "lint-test.nv", 1, 1).parse();
}

function makeNode(tag: string, children: Array<ElementNode | string> = [], attributes: Record<string, string | number | boolean> = {}): ElementNode {
  return { id: `${tag}-1`, tag, attributes, styles: {}, children };
}

describe("F-09 structural lint rules", () => {
  it("a clean tree produces no lint diagnostics", () => {
    const parsed = parse(`component App { render { view(class: "root") { text(content: "Hi") } } }`);
    expect(parsed.root).toBeDefined();
    expect(collectLintDiagnostics(parsed.root!, "clean.nv")).toEqual([]);
  });

  it("flags an element tree that exceeds the depth limit (NOVA-LANG-2009)", () => {
    let node = makeNode("text");
    // Title says the limit is exceeded past depth 32; build one deeper chain.
    for (let i = 0; i <= DEFAULT_LINT_MAX_DEPTH + 2; i++) {
      node = makeNode("view", [node]);
    }
    const diagnostics = collectLintDiagnostics(node, "deep.nv", { version: 1, projectRevision: 1 });
    const depthDiags = diagnostics.filter((d) => d.code === DiagnosticCodes.LANG_TREE_DEPTH_EXCEEDED);
    expect(depthDiags.length).toBeGreaterThanOrEqual(1);
    expect(depthDiags[0].severity).toBe("warning");
    expect(depthDiags[0].title).toBe("Element tree exceeds the depth limit");
  });

  it("respects a custom depth limit via options", () => {
    const tree = makeNode("view", [makeNode("view", [makeNode("text")])]);
    const relax = collectLintDiagnostics(tree, "a.nv", { maxDepth: 64 });
    expect(relax).toEqual([]);
    const strict = collectLintDiagnostics(tree, "a.nv", { maxDepth: 1 });
    expect(strict.map((d) => d.code)).toContain(DiagnosticCodes.LANG_TREE_DEPTH_EXCEEDED);
  });

  it("flags duplicate attribute names on one element (NOVA-LANG-2010)", () => {
    // The parser deduplicates keys, so hand-construct the element.
    const node = { ...makeNode("view"), attributes: { class: "a", Class: "b" } } as ElementNode;
    const diagnostics = collectLintDiagnostics(node, "dup.nv");
    const dupDiags = diagnostics.filter((d) => d.code === DiagnosticCodes.LANG_DUPLICATE_ATTRIBUTE);
    expect(dupDiags).toHaveLength(1);
    expect(dupDiags[0].title).toBe("Duplicate attribute name");
  });

  it("flags an unknown lowercase element as rendering as a div (NOVA-LANG-2011)", () => {
    const node = makeNode("paragraph");
    const diagnostics = collectLintDiagnostics(node, "unknown.nv");
    const unknown = diagnostics.filter((d) => d.code === DiagnosticCodes.LANG_UNKNOWN_ELEMENT);
    expect(unknown).toHaveLength(1);
    expect(unknown[0].title).toBe("Unknown element will render as a div");
  });

  it("does not flag built-in or PascalCase custom elements", () => {
    const tree = makeNode("view", [makeNode("MyCard"), makeNode("text")]);
    expect(collectLintDiagnostics(tree, "ok.nv")).toEqual([]);
  });

  it("works over a fully parsed document end to end", () => {
    const parsed = parse(`component App { render { MyCard { heading(content: "h") } } }`);
    expect(parsed.diagnostics).toHaveLength(0);
    expect(collectLintDiagnostics(parsed.root!, "doc.nv")).toEqual([]);
  });
});
