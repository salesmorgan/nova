import { describe, it, expect } from "vitest";
import { BoundedLRUCache, BoundedTaskQueue, CancellationTokenSource, CoalescingTaskQueue } from "@nova/core";
import { DiagnosticCodes } from "@nova/diagnostics";
import { ProjectDocument, DocumentModel } from "@nova/project-model";
import { Tokenizer, Parser } from "@nova/language";
import { WebCompiler, DevServer } from "@nova/web-engine";

describe("Nova Review Baseline Tests", () => {
  it("Language: Unterminated string should emit diagnostic error", () => {
    const src = `component Test { render { text(content: "unterminated string) } }`;
    const tokens = new Tokenizer(src).tokenize();
    const result = new Parser(tokens, "test.nova").parse();
    expect(result.diagnostics.length).toBeGreaterThan(0);
    expect(result.diagnostics.some(d => d.code === DiagnosticCodes.LANG_UNTERMINATED_STRING)).toBe(true);
  });

  it("Language: Unknown characters should emit diagnostic error", () => {
    const src = `component Test { @#$ render { view {} } }`;
    const tokens = new Tokenizer(src).tokenize();
    const result = new Parser(tokens, "test.nova").parse();
    expect(result.diagnostics.length).toBeGreaterThan(0);
    expect(result.diagnostics.some(d => d.code === DiagnosticCodes.LANG_UNEXPECTED_TOKEN)).toBe(true);
  });

  it("Project Model: move-node and redo must work properly", () => {
    const docModel: DocumentModel = {
      uri: "test.nova",
      version: 1,
      root: {
        id: "root",
        tag: "view",
        attributes: {},
        styles: {},
        children: [
          { id: "child-1", tag: "text", attributes: { content: "1" }, styles: {}, children: [] },
          { id: "child-2", tag: "text", attributes: { content: "2" }, styles: {}, children: [] }
        ]
      }
    };
    const doc = new ProjectDocument(docModel);

    // Test move-node
    const moveRes = doc.applyOperation({
      id: "op-1",
      type: "move-node",
      targetId: "child-1",
      newParentId: "root",
      newIndex: 1,
      timestamp: Date.now()
    });
    expect(moveRes.success).toBe(true);
    expect(doc.model.root.children[1]).toMatchObject({ id: "child-1" });

    // Test undo
    expect(doc.undo()).toBe(true);
    expect(doc.model.root.children[0]).toMatchObject({ id: "child-1" });

    // Test redo
    expect(doc.redo()).toBe(true);
    expect(doc.model.root.children[1]).toMatchObject({ id: "child-1" });
  });

  it("Project Model: Reject duplicate IDs and cyclical parent-child insertion", () => {
    const docModel: DocumentModel = {
      uri: "test.nova",
      version: 1,
      root: {
        id: "root",
        tag: "view",
        attributes: {},
        styles: {},
        children: [
          { id: "node-a", tag: "view", attributes: {}, styles: {}, children: [] }
        ]
      }
    };
    const doc = new ProjectDocument(docModel);

    // Duplicate ID insertion
    const dupRes = doc.applyOperation({
      id: "op-dup",
      type: "insert-node",
      targetId: "root",
      index: 0,
      node: { id: "node-a", tag: "text", attributes: {}, styles: {}, children: [] },
      timestamp: Date.now()
    });
    expect(dupRes.success).toBe(false);
    expect(dupRes.diagnosticCode).toBe(DiagnosticCodes.PROJ_DUPLICATE_IDENTITY);

    // Cycle: Move root under node-a
    const cycleRes = doc.applyOperation({
      id: "op-cycle",
      type: "move-node",
      targetId: "root",
      newParentId: "node-a",
      newIndex: 0,
      timestamp: Date.now()
    });
    expect(cycleRes.success).toBe(false);
  });

  it("Security: HTML output must escape text, attributes, and title", () => {
    const compiler = new WebCompiler();
    const maliciousNode = {
      id: "node-xss",
      tag: "text",
      attributes: {
        content: `<script>alert('xss')</script>`,
        class: `safe-class" onmouseover="alert('xss')`
      },
      styles: {
        color: `red; background: url('javascript:alert(1)')`
      },
      children: []
    };

    const html = compiler.compileToHtml(maliciousNode, {
      title: `<script>alert('title-xss')</script>`
    });

    expect(html).not.toContain("<script>alert('xss')</script>");
    expect(html).toContain("&lt;script&gt;alert(&#39;xss&#39;)&lt;/script&gt;");
    expect(html).not.toContain("<script>alert('title-xss')</script>");
    expect(html).not.toContain("javascript:alert(1)");
  });

  it("Security: DevServer must bind to 127.0.0.1 by default", async () => {
    const server = new DevServer();
    expect(server.host).toBe("127.0.0.1");
  });

  it("Resource Management: CoalescingTaskQueue handles rapid typing without unbounded backlog", async () => {
    const queue = new CoalescingTaskQueue();
    let executedCount = 0;

    for (let rev = 1; rev <= 10; rev++) {
      queue.submit("doc-main", rev, async () => {
        executedCount++;
      });
    }

    await queue.drain();
    expect(executedCount).toBe(1);
  });

  it("Security: Unsafe URL schemes (javascript:, vbscript:, data:) in attributes must be disarmed", () => {
    const compiler = new WebCompiler();
    const node = {
      id: "link-node",
      tag: "view",
      attributes: {
        href: "javascript:alert(document.cookie)",
        src: "vbscript:msgbox",
        action: "data:text/html,<script>alert(1)</script>",
        onclick: "exploit()" // inline JS handler
      },
      styles: {},
      children: []
    };

    const html = compiler.compileToHtml(node);
    expect(html).not.toContain("javascript:");
    expect(html).not.toContain("vbscript:");
    expect(html).not.toContain("data:text/html");
    expect(html).not.toContain("onclick="); // Stripped
  });

  it("Project Model: External code cannot mutate internal document state via model getter", () => {
    const docModel: DocumentModel = {
      uri: "test.nova",
      version: 1,
      root: { id: "root", tag: "view", attributes: {}, styles: {}, children: [] }
    };
    const doc = new ProjectDocument(docModel);

    const snapshot = doc.model;
    // Attempt external mutation directly on returned object
    (snapshot.root.attributes as any).injected = "mutation";

    // Verify internal state remains uncorrupted
    expect(doc.model.root.attributes.injected).toBeUndefined();
  });

  it("Language & Compiler: End-to-end compilation generates valid website structure", () => {
    const source = `component ProfilePage {
      render {
        view(class: "profile-card") {
          text(content: "Alice Developer", class: "name-text")
          button(label: "Connect", class: "btn-connect")
        }
      }
    }`;

    const tokens = new Tokenizer(source).tokenize();
    const parser = new Parser(tokens, "profile.nova");
    const result = parser.parse();

    expect(result.diagnostics).toHaveLength(0);
    expect(result.root).toBeDefined();

    const compiler = new WebCompiler();
    const html = compiler.compileToHtml(result.root!, { title: "User Profile" });

    expect(html).toContain("<!DOCTYPE html>");
    expect(html).toContain("<title>User Profile</title>");
    expect(html).toContain("<p class=\"name-text\">Alice Developer</p>");
    expect(html).toContain("<button class=\"btn-connect\">Connect</button>");
  });
});
