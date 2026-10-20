import { describe, it, expect } from "vitest";
import { Tokenizer, Parser, printNovaElement, unescapeNovaString } from "@nova/language";
import type { ElementNode } from "@nova/project-model";

function parse(source: string) {
  return new Parser(new Tokenizer(source).tokenize(), "fix.nv", 1, 1).parse();
}

function findTag(node: ElementNode | undefined, tag: string): ElementNode | undefined {
  if (!node) return undefined;
  if (node.tag === tag) return node;
  for (const child of node.children) {
    if (typeof child === "string") continue;
    const found = findTag(child, tag);
    if (found) return found;
  }
  return undefined;
}

describe("language fixes: parser depth limit", () => {
  it("reports deeply nested documents instead of overflowing the stack", () => {
    const depth = 5000;
    const source =
      "component App { render { " + "view { ".repeat(depth) + "}".repeat(depth) + " } }";
    let result: ReturnType<typeof parse> | undefined;
    expect(() => {
      result = parse(source);
    }).not.toThrow();
    expect(
      result!.diagnostics.some((d) => d.title.includes("Maximum nesting depth"))
    ).toBe(true);
  }, 30000);
});

describe("language fixes: the serializer can print what the parser accepts", () => {
  it("round-trips a document nested below the serializer limit", () => {
    const depth = 100;
    const source =
      "component App { render { " + "view { ".repeat(depth) + "text(content: \"x\")" + "} ".repeat(depth) + "} }";
    const parsed = parse(source);
    expect(parsed.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    const printed = printNovaElement(parsed.root!);
    expect(printed).not.toContain("serialization depth limit");
    expect(printed).toContain("text(content:");
  });
});

describe("language fixes: positional shorthand does not overwrite a declared attribute", () => {
  it("reports a duplicate content attribute and keeps the declared value", () => {
    const result = parse('component App { render { text(content: "x") "y" } }');
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors.length).toBeGreaterThan(0);
    const text = findTag(result.root, "text");
    expect(text!.attributes["content"]).toBe("x");
  });

  it("still accepts the shorthand when nothing else declares it", () => {
    const result = parse('component App { render { text "hello" } }');
    expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    const text = findTag(result.root, "text");
    expect(text!.attributes["content"]).toBe("hello");
  });
});

describe("language fixes: dotted-path attribute values", () => {
  it("keeps a dotted path intact instead of truncating it", () => {
    const result = parse('component App { render { text(content: item.name) } }');
    expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    const text = findTag(result.root, "text");
    expect(text!.attributes["content"]).toBe("item.name");
  });

  it("keeps a simple identifier value", () => {
    const result = parse('component App { render { text(content: count) } }');
    expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    const text = findTag(result.root, "text");
    expect(text!.attributes["content"]).toBe("count");
  });

  it("still reports a genuinely malformed value", () => {
    const result = parse('component App { render { text(content: @@@) } }');
    expect(result.diagnostics.filter((d) => d.severity === "error").length).toBeGreaterThan(0);
  });
});

describe("language fixes: unknown escapes keep their backslash", () => {
  it("preserves a Windows-style path", () => {
    expect(unescapeNovaString("C:\\Users\\me")).toBe("C:\\Users\\me");
  });

  it("still handles the known escapes", () => {
    expect(unescapeNovaString("a\\nb")).toBe("a\nb");
    expect(unescapeNovaString("a\\\"b")).toBe('a"b');
    expect(unescapeNovaString("a\\\\b")).toBe("a\\b");
  });
});

describe("language fixes: the page shorthand does not report a missing render block", () => {
  it("reports only the empty-page diagnostic", () => {
    const result = parse("page { }");
    const messages = result.diagnostics.map((d) => d.message);
    expect(messages.some((m) => m.includes("Missing render block"))).toBe(false);
    expect(messages.some((m) => /page/i.test(m))).toBe(true);
    expect(result.diagnostics.length).toBe(1);
  });

  it("does not report a missing render block for a valid page", () => {
    const result = parse('page { view { text(content: "x") } }');
    expect(result.diagnostics.filter((d) => d.message.includes("Missing render block"))).toEqual([]);
  });
});

describe("language fixes: void elements cannot have children", () => {
  it("reports children on a void element", () => {
    const result = parse('component App { render { image(src: "x.png") { text(content: "x") } } }');
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors.some((e) => e.message.includes("void element"))).toBe(true);
  });

  it("accepts a void element without children", () => {
    const result = parse('component App { render { image(src: "x.png") } }');
    expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
  });
});
