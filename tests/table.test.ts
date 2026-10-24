import { describe, it, expect } from "vitest";
import { Tokenizer, Parser } from "@nova/language";
import { WebCompiler } from "@nova/web-engine";

function rootOf(src: string) {
  const result = new Parser(new Tokenizer(src).tokenize(), "App.nv", 1, 1).parse();
  if (!result.root) throw new Error("expected a root element");
  return result.root;
}

function compile(src: string): string {
  return new WebCompiler().compileToHtml(rootOf(src), {
    state: { query: "", sort: 0, order: "asc", page: 1, perPage: 2 },
  });
}

describe("tables: sort and filter", () => {
  it("marks a table and its rows for the runtime controller", () => {
    const html = compile(
      'component App { state query = "" state sort = 0 state order = "asc" render { view { table(sort: "sort", order: "order", filter: "query") { row { header(content: "Name") header(content: "Email") } row { cell(content: "Ada") cell(content: "ada@x") } } } } }'
    );

    expect(html).toContain("data-nova-table");
    expect(html).toContain('data-nova-table-sort="sort"');
    expect(html).toContain('data-nova-table-order="order"');
    expect(html).toContain('data-nova-table-filter="query"');
    expect(html).toContain("data-nova-row");
    expect(html).toContain("data-nova-cell");
    expect(html).toContain("data-nova-header-cell");
  });

  it("turns a table header cell into a column header, not a page header", () => {
    const html = compile(
      'component App { render { view { table { row { header(content: "Name") header(content: "Email") } } } } }'
    );

    expect(html).toContain("<th");
    expect(html).not.toContain("<header");
  });

  it("does not leak the table controller keys as HTML attributes", () => {
    const html = compile(
      'component App { render { view { table(sort: "sort", order: "order", filter: "query") { row { cell(content: "Ada") } } } } }'
    );

    expect(html).not.toContain(' sort="sort"');
    expect(html).not.toContain(' order="order"');
    expect(html).not.toContain(' filter="query"');
  });

  it("marks the page state keys and keeps them out of the HTML", () => {
    const html = compile(
      'component App { render { view { table(page: "page", pageSize: "perPage") { row { cell(content: "Ada") } } } } }'
    );

    expect(html).toContain('data-nova-table-page="page"');
    expect(html).toContain('data-nova-table-page-size="perPage"');
    expect(html).not.toContain(' page="page"');
    expect(html).not.toContain(' pageSize="perPage"');
  });

  it("puts a loop inside a table into a tbody, not a div", () => {
    const html = compile(
      'component App { state rows = load("/api/rows") render { view { table { row { header(content: "Name") } for (row in rows.data.rows) { row { cell(content: "{row.name}") } } } } } }'
    );

    expect(html).toContain('<tbody data-nova-for="rows.data.rows"');
    expect(html).toContain("data-nova-for-table-body");
    expect(html).toContain("<template data-nova-for-body><tr");
    expect(html).not.toContain("<div data-nova-for");
  });
});
