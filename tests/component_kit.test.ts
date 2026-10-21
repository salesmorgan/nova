import { describe, it, expect } from "vitest";
import { Tokenizer, Parser } from "@nova/language";
import { WebCompiler } from "@nova/web-engine";

function rootOf(src: string) {
  const result = new Parser(new Tokenizer(src).tokenize(), "App.nv", 1, 1).parse();
  if (!result.root) throw new Error("expected a root element");
  return result.root;
}

function compile(src: string, options: Record<string, unknown> = {}): string {
  const compiler = new WebCompiler();
  return compiler.compileToHtml(rootOf(src), options as any);
}

describe("the component kit: the components", () => {
  it("turns a card into a header, a body and a footer", () => {
    const html = compile(
      'component App { render { view { card(title: "Revenue", subtitle: "This month", footer: "Updated now") { text(content: "body") } } } }'
    );
    expect(html).toContain('data-nova-component="card"');
    expect(html).toContain('class="nova-card"');
    expect(html).toContain('<h3 class="nova-card-title">Revenue</h3>');
    expect(html).toContain('<p class="nova-card-subtitle">This month</p>');
    expect(html).toContain('<div class="nova-card-body">');
    expect(html).toContain("body");
    expect(html).toContain('<div class="nova-card-footer">Updated now</div>');
  });

  it("puts a card without a title straight into the body", () => {
    const html = compile('component App { render { view { card { text(content: "only") } } } }');
    expect(html).toContain('class="nova-card"');
    expect(html).not.toContain('<div class="nova-card-header">');
    expect(html).toContain('<div class="nova-card-body">');
  });

  it("wraps a form control in a field, with the label, the help and the error", () => {
    const html = compile(
      'component App { render { view { field(label: "Email", for: "email", help: "We never share it", error: "Required") { input(name: "email", type: "email") } } } }'
    );
    expect(html).toContain('data-nova-component="field"');
    expect(html).toContain('<label class="nova-field-label" for="email">Email</label>');
    expect(html).toContain('<div class="nova-field-control">');
    expect(html).toContain("name=\"email\"");
    expect(html).toContain('<p class="nova-field-help">We never share it</p>');
    expect(html).toContain('<p class="nova-field-error" role="alert">Required</p>');
  });

  it("turns a stat into a label, a value and a delta", () => {
    const html = compile(
      'component App { render { view { stat(label: "Revenue", value: "$1.2M", delta: "+12%", deltaTone: "up") } } }'
    );
    expect(html).toContain('data-nova-component="stat"');
    expect(html).toContain('<span class="nova-stat-label">Revenue</span>');
    expect(html).toContain('<span class="nova-stat-value">$1.2M</span>');
    expect(html).toContain('<span class="nova-stat-delta nova-stat-delta--up">+12%</span>');
  });

  it("turns a badge into a pill, with a whitelisted tone", () => {
    const html = compile('component App { render { view { badge(text: "Live", tone: "success") } } }');
    expect(html).toContain('data-nova-component="badge"');
    expect(html).toContain('class="nova-badge nova-badge--success"');
    expect(html).toContain("Live");
  });

  it("falls back to the neutral tone for an unknown one", () => {
    const html = compile('component App { render { view { badge(text: "Live", tone: "evil\\" onclick=\\"x") } } }');
    expect(html).toContain("nova-badge--neutral");
    expect(html).not.toContain("onclick=");
  });

  it("escapes the content of a component", () => {
    const html = compile(
      'component App { render { view { card(title: "<script>alert(1)</script>") { text(content: "ok") } } } }'
    );
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).toContain("&lt;script&gt;");
  });

  it("keeps the author's class and id", () => {
    const html = compile('component App { render { view { stat(class: "my-stat", id: "kpi", label: "A", value: "1") } } }');
    expect(html).toContain('class="nova-stat my-stat"');
    expect(html).toContain('id="kpi"');
  });

  it("resolves an interpolated value in a component", () => {
    const html = compile(
      'component App { state name = "Ada" render { view { stat(label: "Hello {name}", value: "1") } } } }',
      { state: { name: "Ada" } }
    );
    expect(html).toContain("Hello Ada");
  });

  it("ships the component stylesheet with the page", () => {
    const html = compile('component App { render { view { card { text(content: "x") } } } }');
    expect(html).toContain("The Nova component kit");
    expect(html).toContain(".nova-card {");
    expect(html).toContain(".nova-field-label {");
    expect(html).toContain(".nova-badge--success {");
  });

  it("compiles the same components in the async path", async () => {
    const compiler = new WebCompiler();
    const html = await compiler.compileToHtmlAsync(
      rootOf('component App { render { view { card(title: "T") { text(content: "b") } } } }'),
      {}
    );
    expect(html).toContain('data-nova-component="card"');
    expect(html).toContain('<h3 class="nova-card-title">T</h3>');
  });

  it("leaves the ordinary elements alone", () => {
    const html = compile('component App { render { view { text(content: "hi") } } }');
    expect(html).not.toContain('data-nova-component');
    expect(html).not.toContain('<div class="nova-card"');
  });
});
