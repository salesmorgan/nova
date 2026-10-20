import { describe, it, expect } from "vitest";
import {
  Tokenizer,
  Parser,
  printNovaComponent,
  printNovaElement,
  NOVA_ELEMENT_CATALOG,
  NOVA_ELEMENT_TAGS,
  isVoidElement,
} from "@nova/language";
import { WebCompiler } from "@nova/web-engine";
import { DiagnosticCodes } from "@nova/diagnostics";

function parse(src: string) {
  return new Parser(new Tokenizer(src).tokenize(), "catalog.nv", 1, 1).parse();
}

const NEW_TAGS = [
  "container", "card", "grid", "section", "nav", "header", "footer",
  "main", "aside", "article", "heading", "link", "label", "input",
  "textarea", "select", "option", "list", "item", "form", "video",
  "audio", "svg", "table", "row", "cell",
];

describe("GAP-LANG-01 element catalog", () => {
  it("exposes the expanded built-in catalog with HTML targets and void flags", () => {
    for (const tag of [...NEW_TAGS, "view", "text", "button", "image"]) {
      expect(NOVA_ELEMENT_TAGS.has(tag)).toBe(true);
      expect(NOVA_ELEMENT_CATALOG[tag]).toBeDefined();
      expect(typeof NOVA_ELEMENT_CATALOG[tag].html).toBe("string");
    }
    expect(NOVA_ELEMENT_CATALOG.section.html).toBe("section");
    expect(NOVA_ELEMENT_CATALOG.nav.html).toBe("nav");
    expect(NOVA_ELEMENT_CATALOG.grid.html).toBe("div");
    expect(NOVA_ELEMENT_CATALOG.list.html).toBe("ul");
    expect(NOVA_ELEMENT_CATALOG.item.html).toBe("li");
    expect(NOVA_ELEMENT_CATALOG.table.html).toBe("table");
    expect(NOVA_ELEMENT_CATALOG.row.html).toBe("tr");
    expect(NOVA_ELEMENT_CATALOG.cell.html).toBe("td");
    expect(NOVA_ELEMENT_CATALOG.heading.html).toBe("h2");
    expect(NOVA_ELEMENT_CATALOG.link.html).toBe("a");
    expect(NOVA_ELEMENT_CATALOG.input.html).toBe("input");
    expect(NOVA_ELEMENT_CATALOG.image.html).toBe("img");
    expect(NOVA_ELEMENT_CATALOG.video.html).toBe("video");
    expect(NOVA_ELEMENT_CATALOG.svg.html).toBe("svg");
  });

  it("classifies void elements", () => {
    expect(isVoidElement("input")).toBe(true);
    expect(isVoidElement("image")).toBe(true);
    expect(isVoidElement("INPUT")).toBe(true);
    expect(isVoidElement("view")).toBe(false);
    expect(isVoidElement("textarea")).toBe(false);
    expect(isVoidElement("not-a-tag")).toBe(false);
  });

  it("parses the whole expanded catalog nested together without diagnostics", () => {
    const src = `component App {
  render {
    form {
      section {
        nav { link(href: "https://example.com", content: "Home") }
        header { heading(content: "Title") }
        article {
          grid {
            card { text(content: "Card A") }
            card { text(content: "Card B") }
          }
          list {
            item(content: "One")
            item(content: "Two")
          }
          table {
            row { cell(content: "A1") cell(content: "B1") }
          }
          label(content: "Name")
          input(type: "text", placeholder: "Name")
          textarea(placeholder: "Notes")
          select { option(content: "First") }
          video(src: "https://example.com/v.mp4")
          audio(src: "https://example.com/a.mp3")
          svg(viewBox: "0 0 24 24")
        }
        footer { heading(content: "End") }
        main { container { text(content: "Main") } }
        aside { text(content: "Aside") }
      }
    }
  }
}`;
    const result = parse(src);
    expect(result.diagnostics).toEqual([]);
    expect(result.root).toBeDefined();
    expect(result.root!.tag).toBe("form");
  });

  it("still rejects unknown lowercase element tags (nesting diagnostic)", () => {
    const result = parse(`component App { render { view { sectionx {} } } }`);
    expect(result.diagnostics.some((d) => d.code === DiagnosticCodes.LANG_INVALID_NESTING)).toBe(true);
  });

  it("serializes and re-parses the expanded catalog (round-trip)", () => {
    const src = `component App {
  render {
    view {
      grid {
        card { heading(content: "Hi") }
        card { input(placeholder: "x") }
      }
      list {
        item(content: "a")
      }
    }
  }
}`;
    const first = parse(src);
    expect(first.diagnostics).toEqual([]);
    const printed = printNovaComponent(first.componentName!, first.root!);
    const second = parse(printed);
    expect(second.diagnostics).toEqual([]);
    expect(printNovaElement(second.root!)).toBe(printNovaElement(first.root!));
  });

  it("prints void elements without a children block", () => {
    const result = parse(`component App { render { view { input(placeholder: "x") } } }`);
    const printed = printNovaElement(result.root!);
    expect(printed).toContain("input(placeholder: \"x\")");
    expect(printed).not.toContain("input(placeholder: \"x\") {");
  });
});

describe("GAP-LANG-01 rendering", () => {
  const compiler = new WebCompiler();

  it("maps every new tag to its HTML5 target", () => {
    const cases: Array<[string, string]> = [
      ["section", "<section"],
      ["nav", "<nav"],
      ["header", "<header"],
      ["footer", "<footer"],
      ["main", "<main"],
      ["aside", "<aside"],
      ["article", "<article"],
      ["heading", "<h2"],
      ["list", "<ul"],
      ["item", "<li"],
      ["table", "<table"],
      ["row", "<tr"],
      ["cell", "<td"],
      ["form", "<form"],
      ["select", "<select"],
      ["option", "<option"],
      ["textarea", "<textarea"],
      ["video", "<video"],
      ["audio", "<audio"],
      ["svg", "<svg"],
    ];
    for (const [tag, htmlTarget] of cases) {
      const node = { id: `n-${tag}`, tag, attributes: {}, styles: {}, children: [] } as any;
      const html = compiler.compileToHtml(node);
      expect(html).toContain(htmlTarget);
    }
  });

  it("renders link as <a href> and disarms javascript: hrefs", () => {
    const safe = compiler.compileToHtml({
      id: "l1", tag: "link", attributes: { href: "https://example.com", content: "Go" }, styles: {}, children: [],
    } as any);
    expect(safe).toContain(`<a`);
    expect(safe).toContain(`href="https://example.com"`);

    const unsafe = compiler.compileToHtml({
      id: "l2", tag: "link", attributes: { href: "javascript:alert(1)", content: "x" }, styles: {}, children: [],
    } as any);
    expect(unsafe).not.toContain("javascript:");
    expect(unsafe).toContain(`href="#"`);
  });

  it("renders void elements self-closed and drops any children", () => {
    const html = compiler.compileToHtml({
      id: "i1",
      tag: "input",
      attributes: { type: "text", placeholder: "Name" },
      styles: {},
      children: [{ id: "c1", tag: "text", attributes: { content: "should not render" }, styles: {}, children: [] }],
    } as any);
    expect(html).toContain(`<input type="text" placeholder="Name" />`);
    expect(html).not.toContain("should not render");
  });

  it("strips inline on* handlers from new elements", () => {
    const html = compiler.compileToHtml({
      id: "s1", tag: "section", attributes: { onmouseover: "evil()", class: "sec" }, styles: {}, children: [],
    } as any);
    expect(html).toContain(`<section class="sec">`);
    expect(html).not.toContain("evil()");
    expect(html).not.toContain("onmouseover");
  });

  it("falls back to <div> for a tag absent from the catalog", () => {
    const html = compiler.compileToHtml({
      id: "u1", tag: "mystery", attributes: { class: "mystery-fallback" }, styles: {}, children: [],
    } as any);
    expect(html).toContain(`<div class="mystery-fallback">`);
  });
});
