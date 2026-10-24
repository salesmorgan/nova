import { describe, it, expect } from "vitest";
import { Tokenizer, Parser, printNovaComponent } from "@nova/language";
import { WebCompiler } from "@nova/web-engine";
import { ElementNode } from "@nova/project-model";

function parse(src: string): ElementNode {
  const result = new Parser(new Tokenizer(src).tokenize(), "App.nv", 1, 1).parse();
  if (!result.root) throw new Error("expected a root element");
  return result.root;
}

function compile(src: string, state?: Record<string, unknown>): string {
  return new WebCompiler().compileToHtml(parse(src), { state: state as never });
}

function loopNode(root: ElementNode): ElementNode {
  const visit = (node: ElementNode): ElementNode | undefined => {
    if (node.tag === "for") return node;
    for (const child of node.children) {
      if (typeof child === "string") continue;
      const found = visit(child);
      if (found) return found;
    }
    return undefined;
  };
  const loop = visit(root);
  if (!loop) throw new Error("expected a for loop");
  return loop;
}

describe("virtualization: the loop options", () => {
  it("parses virtual and overscan as loop options", () => {
    const root = parse(
      'component App { state count = 500 render { view { for (i in count, virtual: "24", overscan: "4") { text(content: "Row {i}") } } } }'
    );
    const loop = loopNode(root);
    expect(loop.attributes.each).toBe("i");
    expect(loop.attributes.in).toBe("count");
    expect(loop.attributes.virtual).toBe("24");
    expect(loop.attributes.overscan).toBe("4");
  });

  it("round-trips the options through the serializer", () => {
    const src =
      'component App { state count = 500 render { view { for (i in count, virtual: "24", overscan: "4") { text(content: "Row {i}") } } } }';
    const printed = printNovaComponent("App", parse(src));
    expect(printed).toContain('for (i in count, virtual: "24", overscan: "4")');
    const reparsed = loopNode(parse(printed));
    expect(reparsed.attributes.virtual).toBe("24");
    expect(reparsed.attributes.overscan).toBe("4");
  });

  it("does not treat a nested comma as an option", () => {
    const root = parse('component App { render { view { for (i in fn(1, 2)) { text(content: "{i}") } } } }');
    const loop = loopNode(root);
    expect(loop.attributes.in).toBe("fn ( 1 , 2 )");
    expect(loop.attributes.virtual).toBeUndefined();
  });

  it("keeps a plain comma in the collection expression", () => {
    const root = parse('component App { render { view { for (i in a, b) { text(content: "{i}") } } } }');
    const loop = loopNode(root);
    expect(loop.attributes.in).toBe("a , b");
    expect(loop.attributes.virtual).toBeUndefined();
  });
});

describe("virtualization: the compiled list", () => {
  it("marks the loop and renders only a first window", () => {
    const html = compile(
      'component App { state count = 500 render { view { for (i in count, virtual: "24", overscan: "4") { text(content: "Row {i}") } } } }',
      { count: 500 }
    );

    expect(html).toContain('data-nova-virtual="24"');
    expect(html).toContain('data-nova-virtual-overscan="4"');
    expect(html).toContain("display: block;");
    expect(html).toContain("Row 20");
    expect(html).not.toContain("Row 21");
    expect(html).toContain('data-nova-for-body');
  });

  it("keeps a table loop in a tbody with the virtual markers", () => {
    const html = compile(
      'component App { state rows = 500 render { view { table { row { header(content: "Name") } for (row in rows, virtual: "32") { row { cell(content: "Row {row}") } } } } } }',
      { rows: 500 }
    );

    expect(html).toContain('<tbody data-nova-for="rows"');
    expect(html).toContain('data-nova-virtual="32"');
    expect(html).toContain("data-nova-for-table-body");
    expect(html).not.toContain("<div data-nova-for");
    expect(html).toContain("Row 20");
    expect(html).not.toContain("Row 21");
  });

  it("leaves a loop without a valid height as a normal loop", () => {
    const html = compile(
      'component App { state count = 5 render { view { for (i in count, virtual: "0") { text(content: "Row {i}") } } } }',
      { count: 5 }
    );
    expect(html).not.toContain("data-nova-virtual=");
    expect(html).toContain("display: contents;");
    expect(html).toContain("Row 5");
  });
});
