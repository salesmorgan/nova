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

const DIALOG = `component App {
  render {
    view {
      button(onClick: "openDialog:settings", content: "Settings")
      dialog(id: "settings", title: "Settings") {
        text(content: "The body")
        button(onClick: "closeDialog:settings", content: "Close")
      }
    }
  }
}`;

describe("the dialog component", () => {
  it("renders a dialog with a panel, a header and a body", () => {
    const html = compile(DIALOG);
    expect(html).toContain('data-nova-component="dialog"');
    expect(html).toContain('class="nova-dialog"');
    expect(html).toContain('<div class="nova-dialog-panel" data-nova-dialog-focus tabindex="-1">');
    expect(html).toContain('<div class="nova-dialog-header">');
    expect(html).toContain('<div class="nova-dialog-body">');
    expect(html).toContain("The body");
  });

  it("starts hidden and is announced as a dialog", () => {
    const html = compile(DIALOG);
    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-modal="true"');
    expect(html).toContain('aria-labelledby="settings-title"');
    expect(html).toContain("hidden>");
  });

  it("gives the title an id the label points at", () => {
    const html = compile(DIALOG);
    expect(html).toContain('<h3 class="nova-dialog-title" id="settings-title">Settings</h3>');
  });

  it("has a close button that a screen reader can name", () => {
    const html = compile(DIALOG);
    expect(html).toContain("data-nova-dialog-close");
    expect(html).toContain('aria-label="Close"');
  });

  it("takes the focus when it opens", () => {
    const html = compile(DIALOG);
    expect(html).toContain("data-nova-dialog-focus");
    expect(html).toContain('tabindex="-1"');
  });

  it("has a backdrop", () => {
    const html = compile(DIALOG);
    expect(html).toContain("data-nova-dialog-backdrop");
  });

  it("opens and closes through the actions", () => {
    const html = compile(DIALOG);
    expect(html).toContain('data-nova-action="openDialog:settings"');
    expect(html).toContain('data-nova-action="closeDialog:settings"');
  });

  it("starts open when the author says so", () => {
    const html = compile(
      'component App { render { view { dialog(id: "d", title: "T", open: true) { text(content: "x") } } } }'
    );
    expect(html).toContain('data-nova-dialog-open="true"');
    expect(html).not.toContain("hidden>");
  });

  it("ships the runtime that gives it the behaviour", () => {
    const html = compile(DIALOG);
    expect(html).toContain("__nova_dialog_runtime");
    expect(html).toContain("openDialog:");
    expect(html).toContain("closeDialog:");
    expect(html).toContain("__novaOpenDialog");
    expect(html).toContain("__novaCloseDialog");
    // The Escape key.
    expect(html).toContain("Escape");
  });

  it("does not ship the runtime when there is no dialog", () => {
    const html = compile('component App { render { view { text(content: "hi") } } }');
    expect(html).not.toContain("__nova_dialog_runtime");
  });

  it("ships the dialog styles with the page", () => {
    const html = compile(DIALOG);
    expect(html).toContain(".nova-dialog-panel {");
    expect(html).toContain(".nova-dialog-backdrop {");
    expect(html).toContain(".nova-dialog[hidden] { display: none; }");
  });

  it("escapes the title", () => {
    const html = compile(
      'component App { render { view { dialog(id: "d", title: "<script>alert(1)</script>") { text(content: "x") } } } }'
    );
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).toContain("&lt;script&gt;");
  });

  it("escapes the dialog id", () => {
    const html = compile(
      'component App { render { view { dialog(id: "a\\" onload=\\"x", title: "T") { text(content: "x") } } } }'
    );
    expect(html).not.toContain('data-nova-dialog="a" onload="x"');
  });

  it("can be animated like any other element", () => {
    const html = compile(
      'component App { render { view { dialog(id: "d", title: "T", animation: "fadeIn") { text(content: "x") } } } }',
      { motion: { animations: [{ name: "fadeIn", keyframes: [{ offset: 0, properties: { opacity: 0 } }], duration: "0.3s" }] } }
    );
    expect(html).toContain('data-nv-anim="fadeIn"');
  });
});
