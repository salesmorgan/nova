import { describe, it, expect } from "vitest";
import {
  Tokenizer,
  Parser,
  printNovaComponent,
  POSITIONAL_CONTENT_ATTR,
} from "@nova/language";
import { DiagnosticCodes } from "@nova/diagnostics";
import type { ElementNode } from "@nova/project-model";

function parse(src: string) {
  return new Parser(new Tokenizer(src).tokenize(), "sugar.nv", 1, 1).parse();
}

function root(src: string): ElementNode {
  const result = parse(src);
  if (!result.root) throw new Error("expected root");
  return result.root;
}

function assertStructurallyEqual(a: ElementNode, b: ElementNode): void {
  expect(a.tag).toBe(b.tag);
  expect(a.styles).toEqual(b.styles);
  expect(a.attributes).toEqual(b.attributes);
  expect(a.children.length).toBe(b.children.length);
  for (let i = 0; i < a.children.length; i++) {
    const ca = a.children[i];
    const cb = b.children[i];
    if (typeof ca === "string" || typeof cb === "string") {
      expect(ca).toBe(cb);
    } else {
      assertStructurallyEqual(ca, cb);
    }
  }
}

describe("GAP-LANG-02 page/section shorthand sugar", () => {
  it("parses `page { ... }` to the same AST as an explicit `component Page`", () => {
    const sugar = parse(`page {
  view {
    text "Hello"
  }
}`);
    const explicit = parse(`component Page {
  render {
    view {
      text(content: "Hello")
    }
  }
}`);
    expect(sugar.diagnostics).toEqual([]);
    expect(explicit.diagnostics).toEqual([]);
    expect(sugar.componentName).toBe("Page");
    expect(explicit.componentName).toBe("Page");
    assertStructurallyEqual(sugar.root!, explicit.root!);
  });

  it("supports a top-level if/for directive inside a page block", () => {
    const r = parse(`page {
  if (visible) {
    view {}
  }
}`);
    expect(r.diagnostics).toEqual([]);
    expect(r.componentName).toBe("Page");
    expect(r.root).toBeDefined();
  });

  it("reports an empty page block", () => {
    const r = parse(`page { }`);
    expect(r.diagnostics.some((d) => d.code === DiagnosticCodes.LANG_MALFORMED_BLOCK)).toBe(true);
  });

  it("reports a missing opening brace for page", () => {
    const r = parse(`page view {}`);
    expect(r.diagnostics.some((d) => d.code === DiagnosticCodes.LANG_MISSING_DELIMITER)).toBe(true);
  });

  it("rejects a page declaration following an explicit component", () => {
    const r = parse(`component App { render { view {} } } page { view {} }`);
    expect(r.diagnostics.some((d) => d.code === DiagnosticCodes.LANG_UNEXPECTED_TOKEN)).toBe(true);
  });

  it("serializes the page sugar back to the canonical component form", () => {
    const r = parse(`page {
  view {
    text "Hi"
  }
}`);
    const printed = printNovaComponent(r.componentName!, r.root!);
    expect(printed).toContain("component Page");
    expect(printed).toContain("render");
    const roundTrip = parse(printed);
    expect(roundTrip.diagnostics).toEqual([]);
    assertStructurallyEqual(roundTrip.root!, r.root!);
  });
});

describe("GAP-LANG-02 positional content shorthand", () => {
  it("maps a bare string to the content attribute without parentheses", () => {
    const node = root(`component App { render { text "Hello" } }`);
    expect(node.tag).toBe("text");
    expect(node.attributes.content).toBe("Hello");
  });

  it("maps a parenthesized leading string to content", () => {
    const node = root(`component App { render { text("Hello") } }`);
    expect(node.attributes.content).toBe("Hello");
  });

  it("maps a positional string on button to the label attribute", () => {
    const node = root(`component App { render { button "Save" } }`);
    expect(node.attributes.label).toBe("Save");
  });

  it("allows explicit attributes after a parenthesized positional value", () => {
    const node = root(`component App { render { link("Home", href: "/home") } }`);
    expect(node.attributes.content).toBe("Home");
    expect(node.attributes.href).toBe("/home");
  });

  it("rejects positional shorthand on a non-content element", () => {
    const r = parse(`component App { render { view("nope") } }`);
    expect(r.diagnostics.some((d) => d.code === DiagnosticCodes.LANG_INVALID_PROPERTY_VALUE)).toBe(true);
  });

  it("rejects a duplicate positional content attribute", () => {
    const r = parse(`component App { render { text(content: "b", "a") } }`);
    expect(r.diagnostics.some((d) => d.title === "Duplicate content attribute")).toBe(true);
  });

  it("exposes the positional mapping for content-bearing elements only", () => {
    expect(POSITIONAL_CONTENT_ATTR.button).toBe("label");
    expect(POSITIONAL_CONTENT_ATTR.text).toBe("content");
    expect(POSITIONAL_CONTENT_ATTR.view).toBeUndefined();
  });
});
