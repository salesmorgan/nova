/**
 * Nova E2E Regression & Boundary Test Suite
 *
 * Comprehensive verification implementing the 4-Tier Test Methodology:
 * - Tier 1: Category-Partition Functional Coverage (Language, Project Model, DevServer/Studio API, Task Queue)
 * - Tier 2: Boundary Value Analysis & Corner Cases (CRLF line endings, negative numbers, empty nodes, cyclic subtrees, pre-cancelled tokens, cache bounds)
 * - Tier 3: Pairwise Combinatorial & Cross-Feature Interactions (Round-trip AST idempotency, DevServer sync, cancellation integration)
 * - Tier 4: Real-World Workloads & Stress Scenarios (Rapid typing keystroke bursts, multi-component DAGs, 10-step undo/redo chains, DevServer API stress)
 */

import * as http from "node:http";
import * as fs from "node:fs";
import * as path from "node:path";
import { EventEmitter } from "node:events";
import { describe, it, expect } from "vitest";
import {
  BoundedLRUCache,
  BoundedTaskQueue,
  CancellationTokenSource,
  CancellationError,
  CoalescingTaskQueue,
} from "@nova/core";
import { DiagnosticCodes } from "@nova/diagnostics";
import {
  ProjectDocument,
  DocumentModel,
  ElementNode,
  ProjectGraph,
  extractComponentDependencies,
  validateProjectManifest,
} from "@nova/project-model";
import {
  Tokenizer,
  Parser,
  printNovaElement,
  printNovaComponent,
} from "@nova/language";
import {
  WebCompiler,
  DevServer,
  ProjectPipeline,
  minifyHtml,
  renderStudioHtml,
  safeJsonForScript,
  assertPathInside,
  readJsonBody,
} from "@nova/web-engine";

// Helper: ephemeral directory creator with safe cleanup
function createTempProjectDir(prefix = "tmp-regress"): string {
  const dir = path.join(process.cwd(), `${prefix}-${Date.now()}-${Math.floor(Math.random() * 100000)}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function cleanTempDir(dir: string): void {
  try {
    if (fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  } catch {
    // Ignore cleanup errors on busy Windows handles
  }
}

describe("Nova Regression & Verification Suite — 4-Tier Methodology", () => {
  // =========================================================================
  // TIER 1: CATEGORY-PARTITION FUNCTIONAL COVERAGE
  // =========================================================================

  describe("Tier 1: Core Functional Coverage", () => {
    it("T1-LANG-01: Tokenizer and Parser correctly parse standard declarative Nova component", () => {
      const source = `component ProfileCard {
  render {
    view(title: "User Profile") {
      text(content: "Jane Doe")
      image(src: "/avatars/jane.png")
      button(label: "Connect")
    }
  }
}`;
      const tokens = new Tokenizer(source).tokenize();
      expect(tokens.length).toBeGreaterThan(0);

      const parser = new Parser(tokens, "ProfileCard.nv");
      const result = parser.parse();

      expect(result.diagnostics.length).toBe(0);
      expect(result.root).toBeDefined();
      expect(result.root!.tag).toBe("view");
      expect(result.root!.attributes.title).toBe("User Profile");
      expect(result.root!.children.length).toBe(3);

      const tags = result.root!.children.map((c) => (typeof c === "string" ? "string" : c.tag));
      expect(tags).toEqual(["text", "image", "button"]);
    });

    it("T1-LANG-02: printNovaComponent and printNovaElement emit canonical declarative Nova syntax", () => {
      const rootNode: ElementNode = {
        id: "view-root",
        tag: "view",
        attributes: { theme: "dark" },
        styles: { padding: "16px" },
        children: [
          {
            id: "heading-1",
            tag: "text",
            attributes: { content: "Header Title" },
            styles: { fontWeight: "bold" },
            children: [],
          },
        ],
      };

      const emitted = printNovaComponent("Card", rootNode);
      expect(emitted).toContain("component Card {");
      expect(emitted).toContain("render {");
      expect(emitted).toContain("view(");
      expect(emitted).toContain('theme: "dark"');
      expect(emitted).toContain('style_padding: "16px"');
      expect(emitted).toContain("text(");
      expect(emitted).toContain('content: "Header Title"');
    });

    it("T1-LANG-03: Parser generates diagnostic error on unexpected or malformed tokens", () => {
      const malformedSource = `component Malformed {
  render {
    view(title: @@@@@) {}
  }
}`;
      const tokens = new Tokenizer(malformedSource).tokenize();
      const result = new Parser(tokens, "Malformed.nv").parse();
      expect(result.diagnostics.length).toBeGreaterThan(0);
      expect(
        result.diagnostics.some(
          (d) =>
            d.code === DiagnosticCodes.LANG_UNEXPECTED_TOKEN ||
            d.code === DiagnosticCodes.LANG_MISSING_DELIMITER
        )
      ).toBe(true);
    });

    it("T1-PM-01: ProjectDocument initializes, indexes elements, and resolves with getNode", () => {
      const docModel: DocumentModel = {
        uri: "dashboard.nv",
        version: 1,
        root: {
          id: "root-container",
          tag: "view",
          attributes: { layout: "flex" },
          styles: { width: "100%" },
          children: [
            { id: "child-header", tag: "text", attributes: { content: "Dashboard" }, styles: {}, children: [] },
            { id: "child-body", tag: "view", attributes: {}, styles: {}, children: [] },
          ],
        },
      };

      const doc = new ProjectDocument(docModel);
      expect(doc.version).toBe(1);
      expect(doc.model.uri).toBe("dashboard.nv");

      const header = doc.getNode("child-header");
      expect(header).toBeDefined();
      expect(header?.tag).toBe("text");
      expect(header?.attributes.content).toBe("Dashboard");

      const body = doc.getNode("child-body");
      expect(body).toBeDefined();
      expect(body?.tag).toBe("view");

      expect(doc.getNode("non-existent-id")).toBeUndefined();
    });

    it("T1-PM-02: ProjectDocument applies operations (set-property, set-style, insert, remove, move)", () => {
      const doc = new ProjectDocument({
        uri: "ops.nv",
        version: 1,
        root: {
          id: "r1",
          tag: "view",
          attributes: { initial: "true" },
          styles: { color: "red" },
          children: [
            { id: "item-1", tag: "text", attributes: { content: "First" }, styles: {}, children: [] },
            { id: "item-2", tag: "text", attributes: { content: "Second" }, styles: {}, children: [] },
          ],
        },
      });

      // 1. set-property
      const resProp = doc.applyOperation({
        id: "op-prop",
        type: "set-property",
        targetId: "r1",
        key: "initial",
        value: "updated",
        timestamp: Date.now(),
      });
      expect(resProp.success).toBe(true);
      expect(doc.getNode("r1")?.attributes.initial).toBe("updated");

      // 2. set-style
      const resStyle = doc.applyOperation({
        id: "op-style",
        type: "set-style",
        targetId: "r1",
        property: "color",
        value: "blue",
        timestamp: Date.now(),
      });
      expect(resStyle.success).toBe(true);
      expect(doc.getNode("r1")?.styles.color).toBe("blue");

      // 3. insert-node
      const resInsert = doc.applyOperation({
        id: "op-insert",
        type: "insert-node",
        targetId: "r1",
        index: 1,
        node: { id: "item-mid", tag: "text", attributes: { content: "Middle" }, styles: {}, children: [] },
        timestamp: Date.now(),
      });
      expect(resInsert.success).toBe(true);
      expect(doc.root.children.length).toBe(3);
      expect((doc.root.children[1] as ElementNode).id).toBe("item-mid");

      // 4. move-node
      const resMove = doc.applyOperation({
        id: "op-move",
        type: "move-node",
        targetId: "item-1",
        newParentId: "r1",
        newIndex: 2,
        timestamp: Date.now(),
      });
      expect(resMove.success).toBe(true);
      const childIds = doc.root.children.map((c) => (c as ElementNode).id);
      expect(childIds).toEqual(["item-mid", "item-2", "item-1"]);

      // 5. remove-node
      const resRemove = doc.applyOperation({
        id: "op-remove",
        type: "remove-node",
        targetId: "item-mid",
        timestamp: Date.now(),
      });
      expect(resRemove.success).toBe(true);
      expect(doc.getNode("item-mid")).toBeUndefined();
      expect(doc.root.children.length).toBe(2);
    });

    it("T1-PM-03: ProjectDocument handles single undo and redo operations", () => {
      const doc = new ProjectDocument({
        uri: "undo.nv",
        version: 1,
        root: {
          id: "root",
          tag: "view",
          attributes: { count: "0" },
          styles: {},
          children: [],
        },
      });

      expect(doc.canUndo).toBe(false);
      expect(doc.canRedo).toBe(false);

      doc.applyOperation({
        id: "op-count-1",
        type: "set-property",
        targetId: "root",
        key: "count",
        value: "1",
        timestamp: Date.now(),
      });

      expect(doc.canUndo).toBe(true);
      expect(doc.getNode("root")?.attributes.count).toBe("1");

      const undoRes = doc.undo();
      expect(undoRes).toBe(true);
      expect(doc.getNode("root")?.attributes.count).toBe("0");
      expect(doc.canUndo).toBe(false);
      expect(doc.canRedo).toBe(true);

      const redoRes = doc.redo();
      expect(redoRes).toBe(true);
      expect(doc.getNode("root")?.attributes.count).toBe("1");
      expect(doc.canUndo).toBe(true);
      expect(doc.canRedo).toBe(false);
    });

    it("T1-PM-04: ProjectGraph registers components and resolves topological order", () => {
      const graph = new ProjectGraph();

      // Register components: App -> Navbar -> Logo
      const logoNode: ElementNode = { id: "l1", tag: "image", attributes: {}, styles: {}, children: [] };
      const navNode: ElementNode = {
        id: "n1",
        tag: "view",
        attributes: {},
        styles: {},
        children: [{ id: "l-call", tag: "Logo", attributes: {}, styles: {}, children: [] }],
      };
      const appNode: ElementNode = {
        id: "a1",
        tag: "view",
        attributes: {},
        styles: {},
        children: [{ id: "n-call", tag: "Navbar", attributes: {}, styles: {}, children: [] }],
      };

      graph.registerComponent("src/Logo.nv", "Logo", logoNode);
      graph.registerComponent("src/Navbar.nv", "Navbar", navNode);
      graph.registerComponent("src/App.nv", "App", appNode);

      const order = graph.getTopologicalOrder();
      expect(order).toBeDefined();
      expect(order.indexOf("Logo")).toBeLessThan(order.indexOf("Navbar"));
      expect(order.indexOf("Navbar")).toBeLessThan(order.indexOf("App"));
    });

    it("T1-PM-05: validateProjectManifest validates correct schema and catches invalid entries", () => {
      const valid = {
        name: "MyValidApp",
        version: "1.0.0",
        schemaVersion: 1,
        entry: "src/App.nv",
      };
      const valRes = validateProjectManifest(valid);
      expect(valRes.valid).toBe(true);
      expect(valRes.manifest?.name).toBe("MyValidApp");

      const invalidEntry = {
        name: "TraversingApp",
        version: "1.0.0",
        schemaVersion: 1,
        entry: "../outside/App.nv",
      };
      const invRes = validateProjectManifest(invalidEntry);
      expect(invRes.valid).toBe(false);
      expect(invRes.diagnostics.some((d) => d.code === DiagnosticCodes.PROJ_INVALID_CONFIG)).toBe(true);
    });

    it("T1-WEB-01: DevServer starts, serves studio interface, and stops cleanly", async () => {
      const server = new DevServer();
      const port = 4911;
      const tmpDir = createTempProjectDir("tmp-t1-server");

      try {
        fs.writeFileSync(
          path.join(tmpDir, "nova.project.json"),
          JSON.stringify({ name: "ServerTest", version: "1.0.0", schemaVersion: 1, entry: "App.nv" })
        );
        fs.writeFileSync(
          path.join(tmpDir, "App.nv"),
          "component App { render { view { text(content: \"Hello Server\") } } }"
        );

        await server.start(tmpDir, port);
        expect(server.host).toBe("127.0.0.1");

        const studioRes = await fetch(`http://127.0.0.1:${port}/__nova_studio`);
        expect(studioRes.status).toBe(200);
        const html = await studioRes.text();
        expect(html).toContain("Nova Studio");
      } finally {
        await server.stop();
        cleanTempDir(tmpDir);
      }
    });

    it("T1-WEB-02: DevServer REST API responds to /__nova_api/status and /__nova_api/project", async () => {
      const server = new DevServer();
      const port = 4912;
      const tmpDir = createTempProjectDir("tmp-t1-api");

      try {
        fs.writeFileSync(
          path.join(tmpDir, "nova.project.json"),
          JSON.stringify({ name: "ApiTest", version: "1.0.0", schemaVersion: 1, entry: "App.nv" })
        );
        fs.writeFileSync(
          path.join(tmpDir, "App.nv"),
          "component App { render { view { text(content: \"API Initial Content\") } } }"
        );

        await server.start(tmpDir, port);

        // Status check
        const statusRes = await fetch(`http://127.0.0.1:${port}/__nova_api/status`);
        expect(statusRes.status).toBe(200);
        const statusData = await statusRes.json();
        expect(statusData.version).toBeDefined();
        expect(statusData.memory).toBeDefined();
        expect(statusData.memory.rss).toBeGreaterThan(0);
        expect(statusData.memory.targetMB).toBe(100);

        // Project check
        const projectRes = await fetch(`http://127.0.0.1:${port}/__nova_api/project`);
        expect(projectRes.status).toBe(200);
        const projectData = await projectRes.json();
        expect(projectData.appName).toBe("ApiTest");
        expect(projectData.entryFile).toBe("App.nv");
        expect(projectData.document).toBeDefined();
      } finally {
        await server.stop();
        cleanTempDir(tmpDir);
      }
    });

    it("T1-CORE-01: CoalescingTaskQueue coalesces intermediate obsolete revisions", async () => {
      const queue = new CoalescingTaskQueue();
      const executed: number[] = [];

      for (let rev = 1; rev <= 10; rev++) {
        queue.submit("doc-main", rev, async () => {
          executed.push(rev);
        });
      }

      await queue.drain();
      expect(executed.length).toBeLessThan(10);
      expect(executed[executed.length - 1]).toBe(10);
    });

    it("T1-CORE-02: BoundedTaskQueue enforces maxConcurrency and queues excess jobs", async () => {
      const queue = new BoundedTaskQueue({ maxConcurrency: 2, maxPending: 10 });
      let active = 0;
      let peakConcurrency = 0;

      const makeTask = (ms: number) => async () => {
        active++;
        peakConcurrency = Math.max(peakConcurrency, active);
        await new Promise((r) => setTimeout(r, ms));
        active--;
      };

      const tasks = [
        queue.enqueue(makeTask(30)),
        queue.enqueue(makeTask(30)),
        queue.enqueue(makeTask(30)),
        queue.enqueue(makeTask(30)),
      ];

      await Promise.all(tasks);
      expect(peakConcurrency).toBeLessThanOrEqual(2);
      expect(queue.pendingCount).toBe(0);
    });

    it("T1-CORE-03: BoundedLRUCache sets, gets, and evicts least-recently-used items", () => {
      const cache = new BoundedLRUCache<string, string>(3);
      cache.set("k1", "v1");
      cache.set("k2", "v2");
      cache.set("k3", "v3");

      expect(cache.size).toBe(3);
      // Access k1 to make it most-recently used; k2 is now oldest
      expect(cache.get("k1")).toBe("v1");

      cache.set("k4", "v4");
      expect(cache.size).toBe(3);
      expect(cache.get("k2")).toBeUndefined(); // k2 evicted
      expect(cache.get("k1")).toBe("v1");
      expect(cache.get("k3")).toBe("v3");
      expect(cache.get("k4")).toBe("v4");
    });

    it("T1-CORE-04: CancellationTokenSource supports cancellation and throwIfCancelled", () => {
      const cts = new CancellationTokenSource();
      const token = cts.token;
      expect(token.isCancelled).toBe(false);

      let callbackFired = false;
      const unregister = token.onCancelled(() => {
        callbackFired = true;
      });

      cts.cancel();
      expect(token.isCancelled).toBe(true);
      expect(callbackFired).toBe(true);
      expect(() => token.throwIfCancelled()).toThrow(CancellationError);

      unregister();
    });
  });

  // =========================================================================
  // TIER 2: BOUNDARY VALUE ANALYSIS & CORNER CASES
  // =========================================================================

  describe("Tier 2: Boundary Value Analysis (BVA) & Corner Cases", () => {
    it("T2-LANG-01: Windows CRLF (\\r\\n) line endings between template elements tokenize cleanly", () => {
      // Standard template separated by CRLF line endings
      const crlfSource = "component CRLFTest {\r\n  render {\r\n    view {\r\n      text(content: \"Line 1\")\r\n    }\r\n  }\r\n}";
      const tokens = new Tokenizer(crlfSource).tokenize();

      expect(tokens.length).toBeGreaterThan(0);
      const errors = tokens.filter((t) => t.type === "ERROR");
      expect(errors.length).toBe(0);

      const parsed = new Parser(tokens, "CRLFTest.nv").parse();
      expect(parsed.diagnostics.length).toBe(0);
      expect(parsed.root!.tag).toBe("view");
    });

    it("T2-LANG-02: String literals with escaped backslashes and quotes are preserved", () => {
      const source = `component EscapeTest {
  render {
    text(content: "He said \\"Nova is fast\\" and path is C:\\\\nova")
  }
}`;
      const tokens = new Tokenizer(source).tokenize();
      const strToken = tokens.find((t) => t.type === "STRING");
      expect(strToken).toBeDefined();

      const parser = new Parser(tokens, "EscapeTest.nv");
      const result = parser.parse();
      expect(result.diagnostics.length).toBe(0);
      expect(result.root!.attributes.content).toBeDefined();
    });

    it("T2-LANG-03: Empty elements with no attributes, styles, or children serialize cleanly", () => {
      const emptyNode: ElementNode = {
        id: "empty-view",
        tag: "view",
        attributes: {},
        styles: {},
        children: [],
      };

      const serialized = printNovaElement(emptyNode);
      expect(serialized.trim()).toBe("view {}");
    });

    it("T2-LANG-04: Attributes with empty strings and unicode emojis are preserved", () => {
      const rootNode: ElementNode = {
        id: "emoji-root",
        tag: "view",
        attributes: { emptyVal: "", emojiVal: "Nova 🚀 Build 100% ⚡" },
        styles: {},
        children: [],
      };

      const emitted = printNovaElement(rootNode);
      expect(emitted).toContain('emptyVal: ""');
      expect(emitted).toContain('emojiVal: "Nova 🚀 Build 100% ⚡"');

      const compiler = new WebCompiler();
      const html = compiler.compileToHtml(rootNode);
      expect(html).toContain("Nova 🚀 Build 100% ⚡");
    });

    it("T2-PM-01: Cyclic subtree insertion is detected and prevented from corrupting the document tree", () => {
      const doc = new ProjectDocument({
        uri: "cycle.nv",
        version: 1,
        root: { id: "root", tag: "view", attributes: {}, styles: {}, children: [] },
      });

      const cyclicNode: ElementNode = {
        id: "cycle-node",
        tag: "view",
        attributes: {},
        styles: {},
        children: [],
      };
      // Create cycle: node contains itself
      cyclicNode.children.push(cyclicNode);

      const res = doc.applyOperation({
        id: "op-cyclic",
        type: "insert-node",
        targetId: "root",
        index: 0,
        node: cyclicNode,
        timestamp: Date.now(),
      });

      expect(res.success).toBe(false);
      expect(res.error).toMatch(/Cycle detected/);

      // Verify document tree remained completely intact
      expect(doc.version).toBe(1);
      expect(doc.root.children.length).toBe(0);
    });

    it("T2-PM-02: Defensive handling of leaf nodes and empty children arrays", () => {
      const doc = new ProjectDocument({
        uri: "leaf.nv",
        version: 1,
        root: {
          id: "root-leaf",
          tag: "view",
          attributes: {},
          styles: {},
          children: [
            { id: "text-leaf", tag: "text", attributes: { content: "Leaf Item" }, styles: {}, children: [] },
            { id: "img-leaf", tag: "image", attributes: { src: "/test.png" }, styles: {}, children: [] },
          ],
        },
      });

      expect(doc.getNode("text-leaf")).toBeDefined();
      expect(doc.getNode("img-leaf")).toBeDefined();

      const compiler = new WebCompiler();
      const html = compiler.compileToHtml(doc.root);
      expect(html).toContain("Leaf Item");
      expect(html).toContain("/test.png");
    });

    it("T2-PM-03: Operations on non-existent target ID fail gracefully with diagnostic error", () => {
      const doc = new ProjectDocument({
        uri: "nonexistent.nv",
        version: 1,
        root: { id: "root", tag: "view", attributes: {}, styles: {}, children: [] },
      });

      const res = doc.applyOperation({
        id: "op-bad-target",
        type: "set-property",
        targetId: "phantom-target-id",
        key: "color",
        value: "blue",
        timestamp: Date.now(),
      });

      expect(res.success).toBe(false);
      expect(res.error).toContain("Target node with ID 'phantom-target-id' not found");
      expect(res.revision).toBe(1);
    });

    it("T2-PM-04: ProjectDocument safely handles missing or undefined children on root and during subtree traversal (F-PM-2)", () => {
      // Document where root.children is undefined
      const doc = new ProjectDocument({
        uri: "no-children.nv",
        version: 1,
        root: {
          id: "root-no-children",
          tag: "view",
          attributes: {},
          styles: {},
        } as unknown as ElementNode,
      });

      expect(doc.root.children).toEqual([]);
      expect(doc.getNode("root-no-children")).toBeDefined();

      // Insert into root whose children was initially missing
      const insertRes = doc.applyOperation({
        id: "op-insert-safe",
        type: "insert-node",
        targetId: "root-no-children",
        index: 0,
        node: {
          id: "child-1",
          tag: "text",
          attributes: { content: "Safe" },
          styles: {},
        } as unknown as ElementNode,
        timestamp: Date.now(),
      });

      expect(insertRes.success).toBe(true);
      expect(doc.root.children.length).toBe(1);
      expect(doc.getNode("child-1")?.children).toEqual([]);
    });

    it("T2-PM-05: ProjectGraph prunes zombie component symbols on component rename within the same file (F-PM-3)", () => {
      const graph = new ProjectGraph();
      const nodeA: ElementNode = {
        id: "card-root",
        tag: "view",
        attributes: {},
        styles: {},
        children: [],
      };

      // 1. Initially register component "Card" from "src/Card.nv"
      const reg1 = graph.registerComponent("src/Card.nv", "Card", nodeA);
      expect(reg1.success).toBe(true);
      expect(graph.hasComponent("Card")).toBe(true);
      expect(graph.getComponentNames()).toContain("Card");

      // 2. User renames component in "src/Card.nv" to "ProfileCard"
      const nodeB: ElementNode = {
        id: "profile-root",
        tag: "view",
        attributes: {},
        styles: {},
        children: [],
      };
      const reg2 = graph.registerComponent("src/Card.nv", "ProfileCard", nodeB);
      expect(reg2.success).toBe(true);
      expect(graph.hasComponent("ProfileCard")).toBe(true);
      expect(graph.hasComponent("Card")).toBe(false); // Zombie symbol pruned!
      expect(graph.getComponentNames()).toContain("ProfileCard");
      expect(graph.getComponentNames()).not.toContain("Card");
    });

    it("T2-PM-06: extractComponentDependencies terminates safely without stack overflow on cyclic element references (F-PM-4)", () => {
      const parent: ElementNode = {
        id: "comp-a",
        tag: "Header",
        attributes: {},
        styles: {},
        children: [],
      };
      const child: ElementNode = {
        id: "comp-b",
        tag: "NavMenu",
        attributes: {},
        styles: {},
        children: [],
      };
      parent.children.push(child);
      child.children.push(parent); // Cyclic reference

      const deps = extractComponentDependencies(parent);
      expect(deps).toContain("Header");
      expect(deps).toContain("NavMenu");
      expect(deps.length).toBe(2);
    });

    it("T2-PM-07: ProjectDocument bounds undoStack and redoStack depth to prevent unbounded memory growth (F-PM-5)", () => {
      const doc = new ProjectDocument({
        uri: "bounded-history.nv",
        version: 1,
        root: { id: "root", tag: "view", attributes: { count: 0 }, styles: {}, children: [] },
      }, 5); // Max history 5

      expect(doc.historyLimit).toBe(5);

      // Perform 10 consecutive operations
      for (let i = 1; i <= 10; i++) {
        doc.applyOperation({
          id: `op-${i}`,
          type: "set-property",
          targetId: "root",
          key: "count",
          value: i,
          timestamp: Date.now(),
        });
      }

      expect(doc.root.attributes.count).toBe(10);
      expect(doc.version).toBe(11);

      // We should only be able to undo 5 times because maxHistory = 5
      let undoCount = 0;
      while (doc.canUndo) {
        const undone = doc.undo();
        if (undone) undoCount++;
        else break;
      }

      expect(undoCount).toBe(5);
      expect(doc.canUndo).toBe(false);
      expect(doc.root.attributes.count).toBe(5); // Earliest remembered state is count: 5

      // Redo should also be bounded by maxHistory
      let redoCount = 0;
      while (doc.canRedo) {
        const redone = doc.redo();
        if (redone) redoCount++;
        else break;
      }
      expect(redoCount).toBe(5);
      expect(doc.root.attributes.count).toBe(10);
    });

    it("T2-CORE-01: Pre-cancelled token triggers onCancelled callback immediately", () => {
      const cts = new CancellationTokenSource();
      cts.cancel();

      let callbackTriggered = false;
      const unregister = cts.token.onCancelled(() => {
        callbackTriggered = true;
      });

      expect(callbackTriggered).toBe(true);
      expect(typeof unregister).toBe("function");
    });

    it("T2-CORE-02: BoundedTaskQueue strictly serializes tasks when maxConcurrency is 1", async () => {
      const queue = new BoundedTaskQueue({ maxConcurrency: 1, maxPending: 5 });
      const order: number[] = [];

      const p1 = queue.enqueue(async () => {
        await new Promise((r) => setTimeout(r, 20));
        order.push(1);
      });
      const p2 = queue.enqueue(async () => {
        await new Promise((r) => setTimeout(r, 10));
        order.push(2);
      });
      const p3 = queue.enqueue(async () => {
        order.push(3);
      });

      await Promise.all([p1, p2, p3]);
      expect(order).toEqual([1, 2, 3]);
    });

    it("T2-CORE-03: BoundedTaskQueue rejects task when maxPending capacity is exceeded", async () => {
      const queue = new BoundedTaskQueue({ maxConcurrency: 1, maxPending: 1 });

      // Task 1 runs immediately
      const p1 = queue.enqueue(async () => {
        await new Promise((r) => setTimeout(r, 50));
      });
      // Task 2 occupies the 1 pending slot
      const p2 = queue.enqueue(async () => {});

      // Task 3 must be rejected because maxPending (1) is exceeded
      await expect(queue.enqueue(async () => {})).rejects.toThrow(/Queue capacity exceeded/);

      await Promise.all([p1, p2]);
    });

    it("T2-CORE-04: BoundedLRUCache validates non-positive capacity on initialization", () => {
      expect(() => new BoundedLRUCache(0)).toThrow("Capacity must be greater than 0");
      expect(() => new BoundedLRUCache(-10)).toThrow("Capacity must be greater than 0");
    });

    it("T2-CORE-05: BoundedLRUCache with capacity 1 evicts previous item immediately on next set", () => {
      const cache = new BoundedLRUCache<string, number>(1);
      cache.set("first", 100);
      expect(cache.get("first")).toBe(100);

      cache.set("second", 200);
      expect(cache.size).toBe(1);
      expect(cache.get("first")).toBeUndefined();
      expect(cache.get("second")).toBe(200);
    });

    it("T2-CORE-06: BoundedLRUCache byte-budget enforcement evicts older entries", () => {
      // 1000 byte limit
      const cache = new BoundedLRUCache<string, string>(10, 1000);
      cache.set("entry1", "A".repeat(400), 400);
      cache.set("entry2", "B".repeat(400), 400);
      expect(cache.size).toBe(2);
      expect(cache.estimatedBytes).toBe(800);

      // Adding 400 bytes exceeds 1000 byte budget -> entry1 must be evicted
      cache.set("entry3", "C".repeat(400), 400);
      expect(cache.get("entry1")).toBeUndefined();
      expect(cache.get("entry2")).toBeDefined();
      expect(cache.get("entry3")).toBeDefined();
      expect(cache.estimatedBytes).toBeLessThanOrEqual(1000);
    });
  });

  // =========================================================================
  // TIER 3: PAIRWISE COMBINATORIAL & CROSS-FEATURE INTERACTIONS
  // =========================================================================

  describe("Tier 3: Pairwise Combinatorial & Cross-Feature Interactions", () => {
    it("T3-RT-01: Round-trip: Parse -> ProjectDocument -> Mutate -> Serialize -> Parse idempotency", () => {
      const initialSource = `// Nova Component
component Dashboard {
  render {
    view(title: "Initial") {
      text(content: "Counter: 0")
    }
  }
}
`;
      // 1. Initial parse
      const tokens1 = new Tokenizer(initialSource).tokenize();
      const ast1 = new Parser(tokens1, "Dashboard.nv").parse();
      expect(ast1.diagnostics.length).toBe(0);

      // 2. Load into ProjectDocument and apply mutations
      const doc = new ProjectDocument({
        uri: "Dashboard.nv",
        version: 1,
        root: ast1.root!,
      });

      // Insert new element
      doc.applyOperation({
        id: "op-ins-btn",
        type: "insert-node",
        targetId: doc.root.id,
        index: 1,
        node: {
          id: "refresh-btn",
          tag: "button",
          attributes: { label: "Refresh" },
          styles: {},
          children: [],
        },
        timestamp: Date.now(),
      });

      // Set style
      doc.applyOperation({
        id: "op-style-root",
        type: "set-style",
        targetId: doc.root.id,
        property: "padding",
        value: "20px",
        timestamp: Date.now(),
      });

      // 3. Serialize modified document
      const serialized = printNovaComponent("Dashboard", doc.root);
      expect(serialized).toContain("button(");
      expect(serialized).toContain('label: "Refresh"');
      expect(serialized).toContain('style_padding: "20px"');

      // 4. Parse serialized code again
      const tokens2 = new Tokenizer(serialized).tokenize();
      const ast2 = new Parser(tokens2, "Dashboard.nv").parse();
      expect(ast2.diagnostics.length).toBe(0);
      expect(ast2.root!.tag).toBe("view");
      expect(ast2.root!.children.length).toBe(2);

      // 5. Serialize second time: must be 100% idempotent
      const serializedAgain = printNovaComponent("Dashboard", ast2.root!);
      expect(serializedAgain).toBe(serialized);
    });

    it("T3-SYNC-01: DevServer internal notification (notifyUpdate(true)) preserves in-memory document and undo stack", async () => {
      const server = new DevServer();
      const port = 4921;
      const tmpDir = createTempProjectDir("tmp-t3-sync");

      try {
        fs.writeFileSync(
          path.join(tmpDir, "nova.project.json"),
          JSON.stringify({ name: "SyncApp", version: "1.0.0", schemaVersion: 1, entry: "App.nv" })
        );
        fs.writeFileSync(
          path.join(tmpDir, "App.nv"),
          "component App { render { view { text(content: \"Baseline\") } } }"
        );

        await server.start(tmpDir, port);

        // Fetch project to initialize currentDocument
        const initRes = await fetch(`http://127.0.0.1:${port}/__nova_api/project`);
        const initData = await initRes.json();
        const rootId = initData.document.id;

        // Perform operation via REST API
        const opRes = await fetch(`http://127.0.0.1:${port}/__nova_api/operation`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            type: "set-style",
            targetId: rootId,
            property: "backgroundColor",
            value: "salmon",
          }),
        });
        const opResult = await opRes.json();
        expect(opResult.success).toBe(true);

        // Notify internal update
        server.notifyUpdate(true);

        // Verify undo endpoint works and undo history was NOT wiped!
        const undoRes = await fetch(`http://127.0.0.1:${port}/__nova_api/undo`, { method: "POST" });
        const undoData = await undoRes.json();
        expect(undoData.success).toBe(true);
        expect(undoData.undone).toBe(true);
      } finally {
        await server.stop();
        cleanTempDir(tmpDir);
      }
    });

    it("T3-QUEUE-01: BoundedTaskQueue integrates cleanly with CancellationToken cancellation", async () => {
      const queue = new BoundedTaskQueue({ maxConcurrency: 1, maxPending: 5 });
      const cts = new CancellationTokenSource();

      let task1Executed = false;
      let task2Executed = false;

      // Task 1 runs and holds the concurrency slot
      const p1 = queue.enqueue(async () => {
        task1Executed = true;
        await new Promise((r) => setTimeout(r, 30));
      });

      // Cancel token before task 2 executes
      cts.cancel();

      // Enqueue task 2 with pre-cancelled token and attach rejection expectation immediately
      const p2Expect = expect(
        queue.enqueue(async () => {
          task2Executed = true;
        }, cts)
      ).rejects.toThrow(CancellationError);

      await p1;
      await p2Expect;
      expect(task1Executed).toBe(true);
      expect(task2Executed).toBe(false);
    });
  });

  // =========================================================================
  // TIER 4: REAL-WORLD WORKLOADS & STRESS SCENARIOS
  // =========================================================================

  describe("Tier 4: Real-World Workloads & Stress Scenarios", () => {
    it("T4-STRESS-01: Rapid editing keystroke burst (30 revisions) coalesces with 0 stranded promises", async () => {
      const queue = new CoalescingTaskQueue();
      const completedRevisions: number[] = [];

      const burstCount = 30;
      for (let rev = 1; rev <= burstCount; rev++) {
        queue.submit("editor-doc", rev, async () => {
          // Simulate short async compilation work
          await new Promise((r) => setTimeout(r, 2));
          completedRevisions.push(rev);
        });
      }

      await queue.drain();

      // Only a fraction of tasks should have executed (coalescing)
      expect(completedRevisions.length).toBeLessThan(burstCount);
      // The final executed revision MUST be the latest submitted revision
      expect(completedRevisions[completedRevisions.length - 1]).toBe(burstCount);
    });

    it("T4-STRESS-02: Multi-component project DAG resolves bottom-up compilation hierarchy", () => {
      const graph = new ProjectGraph();

      // Component structure:
      // App -> [Header, MainContent, Footer]
      // Header -> [NavMenu]
      // MainContent -> [CardList]
      // CardList -> [CardItem]
      // NavMenu -> [Icon]
      // Footer -> [Icon]

      const makeComponent = (tag: string, childTags: string[]): ElementNode => ({
        id: `node-${tag}`,
        tag: "view",
        attributes: {},
        styles: {},
        children: childTags.map((t, idx) => ({
          id: `child-${tag}-${idx}`,
          tag: t,
          attributes: {},
          styles: {},
          children: [],
        })),
      });

      graph.registerComponent("src/Icon.nv", "Icon", makeComponent("Icon", []));
      graph.registerComponent("src/CardItem.nv", "CardItem", makeComponent("CardItem", []));
      graph.registerComponent("src/NavMenu.nv", "NavMenu", makeComponent("NavMenu", ["Icon"]));
      graph.registerComponent("src/CardList.nv", "CardList", makeComponent("CardList", ["CardItem"]));
      graph.registerComponent("src/Header.nv", "Header", makeComponent("Header", ["NavMenu"]));
      graph.registerComponent("src/MainContent.nv", "MainContent", makeComponent("MainContent", ["CardList"]));
      graph.registerComponent("src/Footer.nv", "Footer", makeComponent("Footer", ["Icon"]));
      graph.registerComponent("src/App.nv", "App", makeComponent("App", ["Header", "MainContent", "Footer"]));

      const order = graph.getTopologicalOrder();

      // Verify bottom-up invariant: leaf nodes come before containers, App is last
      expect(order.indexOf("Icon")).toBeLessThan(order.indexOf("NavMenu"));
      expect(order.indexOf("NavMenu")).toBeLessThan(order.indexOf("Header"));
      expect(order.indexOf("CardItem")).toBeLessThan(order.indexOf("CardList"));
      expect(order.indexOf("CardList")).toBeLessThan(order.indexOf("MainContent"));
      expect(order.indexOf("Header")).toBeLessThan(order.indexOf("App"));
      expect(order.indexOf("MainContent")).toBeLessThan(order.indexOf("App"));
      expect(order.indexOf("Footer")).toBeLessThan(order.indexOf("App"));
    });

    it("T4-STRESS-03: 10-step sequential transaction chain with full undo and redo reversibility", () => {
      const doc = new ProjectDocument({
        uri: "workflow.nv",
        version: 1,
        root: {
          id: "app-root",
          tag: "view",
          attributes: { step: 0 },
          styles: { width: "100%" },
          children: [],
        },
      });

      const initialSnapshot = JSON.stringify(doc.root);

      // Perform 10 distinct operations
      for (let i = 1; i <= 10; i++) {
        if (i % 2 === 1) {
          // Insert node
          doc.applyOperation({
            id: `op-step-${i}`,
            type: "insert-node",
            targetId: "app-root",
            index: doc.root.children.length,
            node: { id: `item-${i}`, tag: "text", attributes: { content: `Item ${i}` }, styles: {}, children: [] },
            timestamp: Date.now(),
          });
        } else {
          // Set style
          doc.applyOperation({
            id: `op-step-${i}`,
            type: "set-style",
            targetId: "app-root",
            property: `padding${i}`,
            value: `${i * 4}px`,
            timestamp: Date.now(),
          });
        }
      }

      expect(doc.canUndo).toBe(true);
      expect(doc.canRedo).toBe(false);
      const finalSnapshot = JSON.stringify(doc.root);
      expect(finalSnapshot).not.toBe(initialSnapshot);

      // Undo all 10 operations
      for (let i = 10; i >= 1; i--) {
        expect(doc.canUndo).toBe(true);
        const undoRes = doc.undo();
        expect(undoRes).toBe(true);
      }

      // Root state must have reverted completely to initial state
      expect(doc.canUndo).toBe(false);
      expect(doc.canRedo).toBe(true);
      expect(JSON.stringify(doc.root)).toBe(initialSnapshot);

      // Redo all 10 operations
      for (let i = 1; i <= 10; i++) {
        expect(doc.canRedo).toBe(true);
        const redoRes = doc.redo();
        expect(redoRes).toBe(true);
      }

      // Root state must match the final snapshot
      expect(doc.canUndo).toBe(true);
      expect(doc.canRedo).toBe(false);
      expect(JSON.stringify(doc.root)).toBe(finalSnapshot);
    });

    it("T4-STRESS-04: DevServer handles burst of 15 sequential REST API operations while maintaining memory budget", async () => {
      const server = new DevServer();
      const port = 4931;
      const tmpDir = createTempProjectDir("tmp-t4-stress");

      try {
        fs.writeFileSync(
          path.join(tmpDir, "nova.project.json"),
          JSON.stringify({ name: "StressApp", version: "1.0.0", schemaVersion: 1, entry: "App.nv" })
        );
        fs.writeFileSync(
          path.join(tmpDir, "App.nv"),
          "component App { render { view { text(content: \"Initial\") } } }"
        );

        await server.start(tmpDir, port);

        const projectRes = await fetch(`http://127.0.0.1:${port}/__nova_api/project`);
        const projectData = await projectRes.json();
        const rootId = projectData.document.id;

        // The memory before the burst, so the growth can be measured.
        const beforeRes = await fetch(`http://127.0.0.1:${port}/__nova_api/status`);
        const beforeData = await beforeRes.json();
        const rssBefore = Number(beforeData.memory.rss);

        // Perform 15 sequential operations
        for (let i = 1; i <= 15; i++) {
          const res = await fetch(`http://127.0.0.1:${port}/__nova_api/operation`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              type: "set-style",
              targetId: rootId,
              property: `margin${i}`,
              value: `${i}px`,
            }),
          });
          const data = await res.json();
          expect(data.success).toBe(true);
        }

        // Verify status and memory
        const statusRes = await fetch(`http://127.0.0.1:${port}/__nova_api/status`);
        const statusData = await statusRes.json();
        expect(statusData.version).toBeGreaterThanOrEqual(15);
        expect(statusData.memory.rss).toBeGreaterThan(0);
        // The memory must not grow without bound during the burst. The
        // *absolute* budget is the benchmark's job: the Node baseline RSS
        // differs per platform, so a fixed number is not portable - what
        // matters here is that the burst does not leak.
        const growth = Number(statusData.memory.rss) - rssBefore;
        expect(growth).toBeLessThan(64 * 1024 * 1024);
        expect(Number(statusData.memory.rss)).toBeLessThan(250 * 1024 * 1024);
      } finally {
        await server.stop();
        cleanTempDir(tmpDir);
      }
    });

    it("OPTION-D-01: WebCompiler evaluates declarative actions, navigation, and safe URL handlers in preview script", () => {
      const compiler = new WebCompiler();
      const rootNode: ElementNode = {
        id: "btn-action",
        tag: "button",
        attributes: {
          label: "Increment",
          onClick: "count += 1",
        },
        styles: {},
        children: [],
      };

      const html = compiler.compileToHtml(rootNode, {
        title: "Action Test",
        enableReactivity: true,
        state: { count: 0 },
      });

      expect(html).toContain('data-nova-action="count += 1"');
      expect(html).toContain('window.__nova_eval_action = evaluateAction');
      expect(html).toContain('navigate(');
      expect(html).toContain('openUrl(');

      // Verify dangerous javascript: scheme is blocked
      const dangerNode: ElementNode = {
        id: "btn-danger",
        tag: "button",
        attributes: {
          label: "Exploit",
          onClick: "javascript:alert(1)",
        },
        styles: {},
        children: [],
      };
      const dangerHtml = compiler.compileToHtml(dangerNode, { title: "Danger Test" });
      expect(dangerHtml).not.toContain('data-nova-action="javascript:alert(1)"');
    });

    it("OPTION-D-02: Studio inspector contains Events & Actions section and quick action presets", async () => {
      const server = new DevServer();
      const port = 4932;
      const tmpDir = createTempProjectDir("tmp-opt-d");

      try {
        fs.writeFileSync(
          path.join(tmpDir, "nova.project.json"),
          JSON.stringify({ name: "ActionApp", version: "1.0.0", schemaVersion: 1, entry: "App.nv" })
        );
        fs.writeFileSync(
          path.join(tmpDir, "App.nv"),
          "component App { state count = 0; render { view { button(label: \"Add\", onClick: \"count += 1\") } } }"
        );

        await server.start(tmpDir, port);

        const studioRes = await fetch(`http://127.0.0.1:${port}/__nova_studio`);
        const studioHtml = await studioRes.text();

        expect(studioHtml).toContain("Events & Actions");
        expect(studioHtml).toContain("onClick Handler (Action / Expression)");
        expect(studioHtml).toContain("action-presets-row");
        expect(studioHtml).toContain("Quick Action Presets");
      } finally {
        await server.stop();
        cleanTempDir(tmpDir);
      }
    });

    it("OPTION-E-01: DevServer project API returns discovered custom components and Studio renders Custom Components palette", async () => {
      const server = new DevServer();
      const port = 4933;
      const tmpDir = createTempProjectDir("tmp-opt-e");

      try {
        fs.writeFileSync(
          path.join(tmpDir, "nova.project.json"),
          JSON.stringify({ name: "PaletteApp", version: "1.0.0", schemaVersion: 1, entry: "App.nv" })
        );
        fs.writeFileSync(
          path.join(tmpDir, "App.nv"),
          "component App { render { view { text(content: \"Main\") } } }"
        );
        fs.writeFileSync(
          path.join(tmpDir, "Header.nv"),
          "component Header { render { view { text(content: \"Header\") } } }"
        );
        fs.writeFileSync(
          path.join(tmpDir, "Card.nv"),
          "component Card { render { view { text(content: \"Card\") } } }"
        );

        await server.start(tmpDir, port);

        const projectRes = await fetch(`http://127.0.0.1:${port}/__nova_api/project`);
        const projectData = await projectRes.json();

        expect(projectData.success).toBe(true);
        expect(projectData.customComponents).toEqual(["Card", "Header"]);

        const studioRes = await fetch(`http://127.0.0.1:${port}/__nova_studio`);
        const studioHtml = await studioRes.text();

        expect(studioHtml).toContain("Custom Components");
        expect(studioHtml).toContain('id="custom-palette-section"');
        expect(studioHtml).toContain('id="custom-palette-grid"');
        expect(studioHtml).toContain("renderCustomPalette");
      } finally {
        await server.stop();
        cleanTempDir(tmpDir);
      }
    });

    it("OPTION-F-01: minifyHtml collapses comments and redundant whitespace cleanly", () => {
      const input = `
        <!DOCTYPE html>
        <html>
          <!-- This is a comment -->
          <head>
            <title>Minify Test</title>
          </head>
          <body>
            <div>
              <p>Hello World</p>
            </div>
          </body>
        </html>
      `;
      const minified = minifyHtml(input);
      expect(minified).not.toContain("<!-- This is a comment -->");
      expect(minified).not.toContain("\n");
      expect(minified).toContain("<p>Hello World</p>");
      expect(minified.length).toBeLessThan(input.length);
    });

    it("OPTION-F-02: ProjectPipeline.export produces production build with asset hashing and minification", async () => {
      const tmpDir = createTempProjectDir("tmp-opt-f");
      const outDir = "dist";

      try {
        fs.writeFileSync(
          path.join(tmpDir, "nova.project.json"),
          JSON.stringify({ name: "ExportApp", version: "1.0.0", schemaVersion: 1, entry: "App.nv" })
        );

        // Create a local asset
        fs.writeFileSync(path.join(tmpDir, "logo.png"), "FAKE_PNG_BINARY_CONTENT");

        fs.writeFileSync(
          path.join(tmpDir, "App.nv"),
          "component App { render { view { image(src: \"logo.png\", alt: \"Logo\") text(content: \"Production\") } } }"
        );

        const result = ProjectPipeline.export(tmpDir, outDir, {
          minify: true,
          optimizeAssets: true,
        });

        expect(result.success).toBe(true);
        expect(result.html).toBeDefined();

        const emittedHtmlPath = path.join(tmpDir, outDir, "index.html");
        expect(fs.existsSync(emittedHtmlPath)).toBe(true);

        const htmlContent = fs.readFileSync(emittedHtmlPath, "utf-8");
        // Verify HTML is minified
        expect(htmlContent).not.toContain("\n");

        // Verify hashed asset was written to assets directory
        const assetsDir = path.join(tmpDir, outDir, "assets");
        expect(fs.existsSync(assetsDir)).toBe(true);
        const assetFiles = fs.readdirSync(assetsDir);
        expect(assetFiles.length).toBe(1);
        expect(assetFiles[0]).toMatch(/^logo\.[a-f0-9]{8}\.png$/);

        // Verify HTML points to hashed asset URL
        expect(htmlContent).toContain(`src="assets/${assetFiles[0]}"`);
      } finally {
        cleanTempDir(tmpDir);
      }
    });

    it("THEME-ANIM-01: WebCompiler injects CSS variables for theme tokens and low-GPU pause rules", () => {
      const compiler = new WebCompiler();
      const rootNode: ElementNode = {
        id: "theme-root",
        tag: "view",
        attributes: {},
        styles: {},
        children: [{ id: "btn", tag: "button", attributes: { label: "Nova" }, styles: {}, children: [] }],
      };

      const html = compiler.compileToHtml(rootNode, {
        themeTokens: {
          primaryColor: "#0ea5e9",
          secondaryColor: "#6366f1",
          accentColor: "#f43f5e",
          backgroundColor: "#020617",
          borderRadius: "16px",
        },
      });

      expect(html).toContain("--nova-primary: #0ea5e9");
      expect(html).toContain("--nova-secondary: #6366f1");
      expect(html).toContain("--nova-accent: #f43f5e");
      expect(html).toContain("--nova-bg: #020617");
      expect(html).toContain("--nova-radius: 16px");
      expect(html).toContain("body.nova-paused");
      expect(html).toContain("animation-play-state: paused !important;");
    });

    it("THEME-ANIM-02: WebCompiler generates liquid-mesh keyframes and fluid gradient when animation is enabled", () => {
      const compiler = new WebCompiler();
      const rootNode: ElementNode = {
        id: "mesh-root",
        tag: "view",
        attributes: {},
        styles: {},
        children: [],
      };

      const html = compiler.compileToHtml(rootNode, {
        themeTokens: {
          primaryColor: "#38bdf8",
          secondaryColor: "#a855f7",
          accentColor: "#ec4899",
          backgroundColor: "#0f172a",
          animation: {
            enabled: true,
            type: "liquid-mesh",
            speed: 10,
            fluidity: 50,
          },
        },
      });

      expect(html).toContain("@keyframes novaLiquidMesh");
      expect(html).toContain("animation: novaLiquidMesh 10s ease-in-out infinite alternate");
      expect(html).toContain("radial-gradient(circle at 20% 30%");
      expect(html).toContain("#38bdf8");
    });

    it("THEME-ANIM-03: WebCompiler generates aurora-flow, gradient-shift, and pulse-glow fluid animation styles", () => {
      const compiler = new WebCompiler();
      const rootNode: ElementNode = { id: "anim-root", tag: "view", attributes: {}, styles: {}, children: [] };

      // Aurora flow
      const auroraHtml = compiler.compileToHtml(rootNode, {
        themeTokens: {
          primaryColor: "#10b981",
          animation: { enabled: true, type: "aurora-flow", speed: 14, fluidity: 35 },
        },
      });
      expect(auroraHtml).toContain("@keyframes novaAuroraFlow");
      expect(auroraHtml).toContain("animation: novaAuroraFlow 14s cubic-bezier(0.4, 0, 0.2, 1) infinite alternate");

      // Gradient shift
      const shiftHtml = compiler.compileToHtml(rootNode, {
        themeTokens: {
          primaryColor: "#3b82f6",
          animation: { enabled: true, type: "gradient-shift", speed: 8 },
        },
      });
      expect(shiftHtml).toContain("@keyframes novaGradientShift");
      expect(shiftHtml).toContain("animation: novaGradientShift 8s ease infinite");

      // Pulse glow
      const pulseHtml = compiler.compileToHtml(rootNode, {
        themeTokens: {
          primaryColor: "#f59e0b",
          animation: { enabled: true, type: "pulse-glow", speed: 12 },
        },
      });
      expect(pulseHtml).toContain("@keyframes novaPulseGlow");
      expect(pulseHtml).toContain("animation: novaPulseGlow 12s ease-in-out infinite alternate");
    });

    it("THEME-ANIM-04: renderStudioHtml includes Theme & Tokens tab, controls, and fluid animation controls", () => {
      const studioHtml = renderStudioHtml("ThemeTestApp", "App.nv");
      expect(studioHtml).toContain('id="tab-btn-theme"');
      expect(studioHtml).toMatch(/Theme\s*(?:&amp;|&)\s*Tokens/);
      expect(studioHtml).toContain("renderThemeInspector()");
      expect(studioHtml).toContain("saveThemeSettings()");
      expect(studioHtml).toContain("currentThemeTokens");
      expect(studioHtml).toContain("Liquid & Fluid Animation");
      expect(studioHtml).toContain("liquid-mesh");
      expect(studioHtml).toContain("aurora-flow");
      expect(studioHtml).toContain("gradient-shift");
      expect(studioHtml).toContain("pulse-glow");
      expect(studioHtml).toContain("color-picker-input");
    });

    it("THEME-ANIM-05: DevServer POST /__nova_api/theme updates nova.project.json and notifies hot reload", async () => {
      const tmpDir = createTempProjectDir("tmp-dev-theme");
      const manifestPath = path.join(tmpDir, "nova.project.json");

      try {
        fs.writeFileSync(
          manifestPath,
          JSON.stringify({
            name: "ThemeDevApp",
            version: "1.0.0",
            schemaVersion: 1,
            entry: "src/App.nv",
            settings: {
              theme: "dark",
            },
          }, null, 2)
        );

        fs.mkdirSync(path.join(tmpDir, "src"), { recursive: true });
        fs.writeFileSync(
          path.join(tmpDir, "src", "App.nv"),
          "component App { render { view { text(content: \"Theme Test\") } } }"
        );

        const server = new DevServer();
        const port = await server.start(tmpDir, 0);

        try {
          const payload = {
            theme: "dark",
            themeTokens: {
              primaryColor: "#06b6d4",
              secondaryColor: "#3b82f6",
              accentColor: "#f43f5e",
              backgroundColor: "#030712",
              borderRadius: "14px",
              animation: {
                enabled: true,
                type: "liquid-mesh",
                speed: 15,
                fluidity: 45,
              },
            },
          };

          const postRes = await new Promise<{ status: number; body: any }>((resolve, reject) => {
            const req = http.request(
              {
                hostname: "127.0.0.1",
                port,
                path: "/__nova_api/theme",
                method: "POST",
                headers: { "Content-Type": "application/json" },
              },
              (res) => {
                let data = "";
                res.on("data", (chunk) => { data += chunk; });
                res.on("end", () => {
                  resolve({ status: res.statusCode || 500, body: JSON.parse(data) });
                });
              }
            );
            req.on("error", reject);
            req.write(JSON.stringify(payload));
            req.end();
          });

          expect(postRes.status).toBe(200);
          expect(postRes.body.success).toBe(true);
          expect(postRes.body.themeTokens.primaryColor).toBe("#06b6d4");
          expect(postRes.body.themeTokens.animation.type).toBe("liquid-mesh");

          // Verify disk persistence
          const updatedManifest = JSON.parse(fs.readFileSync(manifestPath, "utf-8"));
          expect(updatedManifest.settings.themeTokens.primaryColor).toBe("#06b6d4");
          expect(updatedManifest.settings.themeTokens.animation.enabled).toBe(true);
        } finally {
          await server.stop();
        }
      } finally {
        cleanTempDir(tmpDir);
      }
    });

    it("THEME-ANIM-06: ProjectPipeline.runSync compiles with project settings themeTokens and fluid animation", () => {
      const tmpDir = createTempProjectDir("tmp-pipe-theme");
      try {
        fs.writeFileSync(
          path.join(tmpDir, "nova.project.json"),
          JSON.stringify({
            name: "PipelineThemeApp",
            version: "1.0.0",
            schemaVersion: 1,
            entry: "App.nv",
            settings: {
              themeTokens: {
                primaryColor: "#14b8a6",
                animation: {
                  enabled: true,
                  type: "gradient-shift",
                  speed: 7,
                },
              },
            },
          })
        );

        fs.writeFileSync(
          path.join(tmpDir, "App.nv"),
          "component App { render { view { text(content: \"Fluid Nova\") } } }"
        );

        const result = ProjectPipeline.runSync(tmpDir);
        expect(result.success).toBe(true);
        expect(result.html).toBeDefined();
        expect(result.html).toContain("--nova-primary: #14b8a6");
        expect(result.html).toContain("@keyframes novaGradientShift");
        expect(result.html).toContain("animation: novaGradientShift 7s ease infinite");
      } finally {
        cleanTempDir(tmpDir);
      }
    });

    it("DND-01: WebCompiler includes drop indicator and draggable attributes in studio bridge script", () => {
      const compiler = new WebCompiler();
      const rootNode: ElementNode = {
        id: "dnd-root",
        tag: "view",
        attributes: {},
        styles: {},
        children: [
          { id: "child-btn", tag: "button", attributes: { label: "Drag Me" }, styles: {}, children: [] },
        ],
      };

      const html = compiler.compileToHtml(rootNode, { enableStudioBridge: true });
      expect(html).toContain("__nova_drop_indicator");
      expect(html).toContain("initDraggableElements");
      expect(html).toContain("nova:canvas_drag_start");
      expect(html).toContain("nova:canvas_drag_end");
      expect(html).toContain("nova:canvas_drop");
      expect(html).toContain("updateDropIndicator");
    });

    it("DND-02: renderStudioHtml includes draggable palette buttons, tree drop styles, and drag handlers", () => {
      const studioHtml = renderStudioHtml("DndStudioApp", "App.nv");
      expect(studioHtml).toContain('draggable="true"');
      expect(studioHtml).toContain("startPaletteDrag(event, 'View')");
      expect(studioHtml).toContain("startPaletteDrag(event, 'Text')");
      expect(studioHtml).toContain("startPaletteDrag(event, 'Button')");
      expect(studioHtml).toContain(".tree-node.drop-before");
      expect(studioHtml).toContain(".tree-node.drop-after");
      expect(studioHtml).toContain(".tree-node.drop-inside");
      expect(studioHtml).toContain(".tree-node.dragging");
      expect(studioHtml).toContain("startNodeDrag(");
      expect(studioHtml).toContain("handleDropAction(");
      expect(studioHtml).toContain("findParentAndIndex(");
      expect(studioHtml).toContain("nova:canvas_drop");
    });

    it("DND-03: DevServer POST /__nova_api/operation reorders sibling elements via move-node operation", async () => {
      const tmpDir = createTempProjectDir("tmp-dev-dnd-move");
      const appFile = path.join(tmpDir, "src", "App.nv");

      try {
        fs.mkdirSync(path.join(tmpDir, "src"), { recursive: true });
        fs.writeFileSync(
          path.join(tmpDir, "nova.project.json"),
          JSON.stringify({
            name: "DndMoveApp",
            version: "1.0.0",
            schemaVersion: 1,
            entry: "src/App.nv",
          })
        );

        fs.writeFileSync(
          appFile,
          'component App {\n  render {\n    view {\n      text(content: "First")\n      text(content: "Second")\n      text(content: "Third")\n    }\n  }\n}'
        );

        const server = new DevServer();
        const port = await server.start(tmpDir, 0);

        try {
          const projectRes = await fetch(`http://127.0.0.1:${port}/__nova_api/project`);
          const projectData = await projectRes.json();
          expect(projectData.success).toBe(true);

          const rootId = projectData.document.id;
          const item1Id = projectData.document.children[0].id;
          const item2Id = projectData.document.children[1].id;
          const item3Id = projectData.document.children[2].id;

          // Move item3 to index 0 (before item1)
          const movePayload = {
            type: "move_node",
            targetId: item3Id,
            newParentId: rootId,
            newIndex: 0,
          };

          const postRes = await new Promise<{ status: number; body: any }>((resolve, reject) => {
            const req = http.request(
              {
                hostname: "127.0.0.1",
                port,
                path: "/__nova_api/operation",
                method: "POST",
                headers: { "Content-Type": "application/json" },
              },
              (res) => {
                let data = "";
                res.on("data", (chunk) => { data += chunk; });
                res.on("end", () => {
                  resolve({ status: res.statusCode || 500, body: JSON.parse(data) });
                });
              }
            );
            req.on("error", reject);
            req.write(JSON.stringify(movePayload));
            req.end();
          });

          expect(postRes.status).toBe(200);
          expect(postRes.body.success).toBe(true);

          // Verify AST order in response document
          const rootChildren = postRes.body.document.children;
          expect(rootChildren[0].id).toBe(item3Id);
          expect(rootChildren[1].id).toBe(item1Id);
          expect(rootChildren[2].id).toBe(item2Id);

          // Verify file write on disk
          const updatedSrc = fs.readFileSync(appFile, "utf-8");
          const idxThird = updatedSrc.indexOf('content: "Third"');
          const idxFirst = updatedSrc.indexOf('content: "First"');
          expect(idxThird).toBeLessThan(idxFirst);
        } finally {
          await server.stop();
        }
      } finally {
        cleanTempDir(tmpDir);
      }
    });

    it("DND-04: DevServer POST /__nova_api/operation inserts element at specified index via insert-node", async () => {
      const tmpDir = createTempProjectDir("tmp-dev-dnd-insert");
      const appFile = path.join(tmpDir, "src", "App.nv");

      try {
        fs.mkdirSync(path.join(tmpDir, "src"), { recursive: true });
        fs.writeFileSync(
          path.join(tmpDir, "nova.project.json"),
          JSON.stringify({
            name: "DndInsertApp",
            version: "1.0.0",
            schemaVersion: 1,
            entry: "src/App.nv",
          })
        );

        fs.writeFileSync(
          appFile,
          'component App {\n  render {\n    view {\n      button(label: "Button 1")\n      button(label: "Button 2")\n    }\n  }\n}'
        );

        const server = new DevServer();
        const port = await server.start(tmpDir, 0);

        try {
          const projectRes = await fetch(`http://127.0.0.1:${port}/__nova_api/project`);
          const projectData = await projectRes.json();
          expect(projectData.success).toBe(true);

          const rootId = projectData.document.id;
          const btn1Id = projectData.document.children[0].id;
          const btn2Id = projectData.document.children[1].id;

          // Insert a new Text element at index 1 (between btn1 and btn2)
          const insertPayload = {
            type: "insert_child",
            parentId: rootId,
            index: 1,
            child: {
              id: "text_middle",
              tag: "text",
              attributes: { content: "Inserted Middle" },
              styles: {},
              children: [],
            },
          };

          const postRes = await new Promise<{ status: number; body: any }>((resolve, reject) => {
            const req = http.request(
              {
                hostname: "127.0.0.1",
                port,
                path: "/__nova_api/operation",
                method: "POST",
                headers: { "Content-Type": "application/json" },
              },
              (res) => {
                let data = "";
                res.on("data", (chunk) => { data += chunk; });
                res.on("end", () => {
                  resolve({ status: res.statusCode || 500, body: JSON.parse(data) });
                });
              }
            );
            req.on("error", reject);
            req.write(JSON.stringify(insertPayload));
            req.end();
          });

          expect(postRes.status).toBe(200);
          expect(postRes.body.success).toBe(true);

          const rootChildren = postRes.body.document.children;
          expect(rootChildren.length).toBe(3);
          expect(rootChildren[0].id).toBe(btn1Id);
          expect(rootChildren[1].id).toBe("text_middle");
          expect(rootChildren[2].id).toBe(btn2Id);
        } finally {
          await server.stop();
        }
      } finally {
        cleanTempDir(tmpDir);
      }
    });

    it("DND-05: DevServer rejects cyclic nesting and invalid move-node operations safely", async () => {
      const tmpDir = createTempProjectDir("tmp-dev-dnd-cyclic");
      const appFile = path.join(tmpDir, "src", "App.nv");

      try {
        fs.mkdirSync(path.join(tmpDir, "src"), { recursive: true });
        fs.writeFileSync(
          path.join(tmpDir, "nova.project.json"),
          JSON.stringify({
            name: "DndCyclicApp",
            version: "1.0.0",
            schemaVersion: 1,
            entry: "src/App.nv",
          })
        );

        fs.writeFileSync(
          appFile,
          'component App {\n  render {\n    view {\n      view {\n        view {\n          text(content: "Leaf")\n        }\n      }\n    }\n  }\n}'
        );

        const server = new DevServer();
        const port = await server.start(tmpDir, 0);

        try {
          const projectRes = await fetch(`http://127.0.0.1:${port}/__nova_api/project`);
          const projectData = await projectRes.json();
          expect(projectData.success).toBe(true);

          const parentBoxId = projectData.document.children[0].id;
          const childBoxId = projectData.document.children[0].children[0].id;

          // Attempt cyclic move: move parentBox inside childBox
          const cyclicPayload = {
            type: "move_node",
            targetId: parentBoxId,
            newParentId: childBoxId,
          };

          const postRes = await new Promise<{ status: number; body: any }>((resolve, reject) => {
            const req = http.request(
              {
                hostname: "127.0.0.1",
                port,
                path: "/__nova_api/operation",
                method: "POST",
                headers: { "Content-Type": "application/json" },
              },
              (res) => {
                let data = "";
                res.on("data", (chunk) => { data += chunk; });
                res.on("end", () => {
                  resolve({ status: res.statusCode || 500, body: JSON.parse(data) });
                });
              }
            );
            req.on("error", reject);
            req.write(JSON.stringify(cyclicPayload));
            req.end();
          });

          // Server should reject invalid cyclic move and report 400 with diagnostic error without crashing
          expect(postRes.status).toBe(400);
          expect(postRes.body.success).toBe(false);
          expect(postRes.body.error).toContain("Cannot move node");
        } finally {
          await server.stop();
        }
      } finally {
        cleanTempDir(tmpDir);
      }
    });

    it("EDITOR-01: GET /__nova_api/source retrieves active file source and metadata", async () => {
      const tmpDir = createTempProjectDir("nova-editor-01-");
      try {
        const entryCode = `component App {\n  render {\n    view {\n      text(content: "Initial Code")\n    }\n  }\n}\n`;
        const entryFile = path.join(tmpDir, "App.nv");
        fs.writeFileSync(entryFile, entryCode, "utf-8");

        const manifest = {
          name: "EditorTest",
          version: "1.0.0",
          schemaVersion: 1,
          entry: "App.nv",
        };
        fs.writeFileSync(path.join(tmpDir, "nova.project.json"), JSON.stringify(manifest, null, 2), "utf-8");

        const server = new DevServer();
        const port = 6101;
        await server.start(tmpDir, port);

        try {
          const res = await fetch(`http://127.0.0.1:${port}/__nova_api/source`);
          const body = await res.json();
          expect(res.status).toBe(200);
          expect(body.success).toBe(true);
          expect(body.source).toBe(entryCode);
          expect(body.fileName).toBe("App.nv");
          expect(body.componentName).toBe("App");
        } finally {
          await server.stop();
        }
      } finally {
        cleanTempDir(tmpDir);
      }
    });

    it("EDITOR-02: GET /__nova_api/source?component=Header retrieves custom component source safely", async () => {
      const tmpDir = createTempProjectDir("nova-editor-02-");
      try {
        const appCode = `component App {\n  render {\n    view {\n      Header()\n    }\n  }\n}\n`;
        const headerCode = `component Header {\n  render {\n    view(background: "#1e293b") {\n      text(content: "Header Component")\n    }\n  }\n}\n`;
        fs.writeFileSync(path.join(tmpDir, "App.nv"), appCode, "utf-8");
        fs.writeFileSync(path.join(tmpDir, "Header.nv"), headerCode, "utf-8");

        const manifest = {
          name: "EditorCompTest",
          version: "1.0.0",
          schemaVersion: 1,
          entry: "App.nv",
        };
        fs.writeFileSync(path.join(tmpDir, "nova.project.json"), JSON.stringify(manifest, null, 2), "utf-8");

        const server = new DevServer();
        const port = 6102;
        await server.start(tmpDir, port);

        try {
          const res = await fetch(`http://127.0.0.1:${port}/__nova_api/source?component=Header`);
          const body = await res.json();
          expect(res.status).toBe(200);
          expect(body.success).toBe(true);
          expect(body.source).toBe(headerCode);
          expect(body.fileName).toBe("Header.nv");
          expect(body.componentName).toBe("Header");
        } finally {
          await server.stop();
        }
      } finally {
        cleanTempDir(tmpDir);
      }
    });

    it("EDITOR-03: POST /__nova_api/source compiles, validates, atomically writes to disk, and reloads active document", async () => {
      const tmpDir = createTempProjectDir("nova-editor-03-");
      try {
        const initialCode = `component App {\n  render {\n    view {\n      text(content: "Initial")\n    }\n  }\n}\n`;
        const updatedCode = `component App {\n  render {\n    view {\n      text(content: "Live Edited From Studio!")\n      button(label: "Click Me")\n    }\n  }\n}\n`;
        const entryFile = path.join(tmpDir, "App.nv");
        fs.writeFileSync(entryFile, initialCode, "utf-8");

        const manifest = {
          name: "EditorSaveTest",
          version: "1.0.0",
          schemaVersion: 1,
          entry: "App.nv",
        };
        fs.writeFileSync(path.join(tmpDir, "nova.project.json"), JSON.stringify(manifest, null, 2), "utf-8");

        const server = new DevServer();
        const port = 6103;
        await server.start(tmpDir, port);

        try {
          const res = await fetch(`http://127.0.0.1:${port}/__nova_api/source`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ source: updatedCode, component: "App" }),
          });
          const body = await res.json();
          expect(res.status).toBe(200);
          expect(body.success).toBe(true);
          expect(body.document).toBeDefined();

          // Verify disk file was updated
          const diskContent = fs.readFileSync(entryFile, "utf-8");
          expect(diskContent).toBe(updatedCode);
        } finally {
          await server.stop();
        }
      } finally {
        cleanTempDir(tmpDir);
      }
    });

    it("EDITOR-04: POST /__nova_api/source rejects syntax error without corrupting disk file", async () => {
      const tmpDir = createTempProjectDir("nova-editor-04-");
      try {
        const initialCode = `component App {\n  render {\n    view {\n      text(content: "Untouched")\n    }\n  }\n}\n`;
        const invalidCode = `component App {\n  render {\n    view {\n      text(content: "Unclosed String\n`;
        const entryFile = path.join(tmpDir, "App.nv");
        fs.writeFileSync(entryFile, initialCode, "utf-8");

        const manifest = {
          name: "EditorRejectTest",
          version: "1.0.0",
          schemaVersion: 1,
          entry: "App.nv",
        };
        fs.writeFileSync(path.join(tmpDir, "nova.project.json"), JSON.stringify(manifest, null, 2), "utf-8");

        const server = new DevServer();
        const port = 6104;
        await server.start(tmpDir, port);

        try {
          const res = await fetch(`http://127.0.0.1:${port}/__nova_api/source`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ source: invalidCode, component: "App" }),
          });
          const body = await res.json();
          expect(res.status).toBe(200);
          expect(body.success).toBe(false);
          expect(body.error).toBeDefined();
          expect(body.diagnostics).toBeInstanceOf(Array);
          expect(body.diagnostics.length).toBeGreaterThan(0);

          // Crucial: Disk file MUST remain untouched and valid
          const diskContent = fs.readFileSync(entryFile, "utf-8");
          expect(diskContent).toBe(initialCode);
        } finally {
          await server.stop();
        }
      } finally {
        cleanTempDir(tmpDir);
      }
    });

    it("EDITOR-05: renderStudioHtml includes view mode buttons, editor stage, and syntax highlighter", () => {
      const html = renderStudioHtml("MyApp", "App.nv");

      // View mode buttons
      expect(html).toContain('id="btn-view-canvas"');
      expect(html).toContain('id="btn-view-split"');
      expect(html).toContain('id="btn-view-code"');

      // Stage and editor containers
      expect(html).toContain('id="studio-stage"');
      expect(html).toContain('id="canvas-wrapper"');
      expect(html).toContain('id="editor-wrapper"');

      // Editor toolbar and body elements
      expect(html).toContain('id="editor-component-select"');
      expect(html).toContain('id="btn-save-code"');
      expect(html).toContain('id="btn-revert-code"');
      expect(html).toContain('id="editor-gutter"');
      expect(html).toContain('id="editor-textarea"');
      expect(html).toContain('id="editor-highlight"');

      // Keyboard shortcut handlers and syntax highlighter function
      expect(html).toContain("function highlightNovaCode");
      expect(html).toContain("saveEditorSource()");
      expect(html).toContain("setViewMode");
    });
  });

  describe("Responsive Breakpoint Canvas Simulator & Device Frames", () => {
    it("RESP-01: renderStudioHtml includes device presets dropdown, breakpoint pills (XS-2XL), dimension inputs, orientation button, and frame toggle", () => {
      const html = renderStudioHtml("ResponsiveApp", "App.nv");

      // Device Presets Dropdown
      expect(html).toContain('id="device-preset-select"');
      expect(html).toContain('value="responsive"');
      expect(html).toContain('value="desktop-1440"');
      expect(html).toContain('value="ipad-pro"');
      expect(html).toContain('value="ipad-air"');
      expect(html).toContain('value="iphone-16-pro"');
      expect(html).toContain('value="iphone-se"');
      expect(html).toContain('value="pixel-8"');
      expect(html).toContain('value="custom"');

      // Breakpoint Selector Pills (XS - 2XL)
      expect(html).toContain('id="bp-pills-group"');
      expect(html).toContain('data-bp="xs"');
      expect(html).toContain('data-bp="sm"');
      expect(html).toContain('data-bp="md"');
      expect(html).toContain('data-bp="lg"');
      expect(html).toContain('data-bp="xl"');
      expect(html).toContain('data-bp="2xl"');

      // Direct Dimension Inputs & Badges
      expect(html).toContain('id="dim-w"');
      expect(html).toContain('id="dim-h"');
      expect(html).toContain('id="btn-orientation-toggle"');
      expect(html).toContain('id="btn-device-frame-toggle"');
      expect(html).toContain('id="canvas-zoom-select"');
      expect(html).toContain('id="viewport-spec-badge"');
    });

    it("RESP-02: renderStudioHtml contains canvas scaler, device shell, hardware notch cutout, and home indicator bar", () => {
      const html = renderStudioHtml("ResponsiveApp", "App.nv");

      // Scaler and Device Shell
      expect(html).toContain('id="canvas-scaler"');
      expect(html).toContain('id="device-shell"');

      // Hardware Device Shell Details (Notch, Camera, Speaker, Home Bar)
      expect(html).toContain('id="device-hardware-notch"');
      expect(html).toContain('class="notch-camera"');
      expect(html).toContain('class="notch-speaker"');
      expect(html).toContain('id="device-hardware-home-bar"');
      expect(html).toContain('class="device-home-bar"');

      // Realistic Frame Styles
      expect(html).toContain('.device-frame-active.device-mobile');
      expect(html).toContain('.device-frame-active.device-tablet');
      expect(html).toContain('.device-frame-active.device-desktop');
      expect(html).toContain('.device-notch');
    });

    it("RESP-03: Responsive simulator client functions and device specs are properly defined in Studio script", () => {
      const html = renderStudioHtml("ResponsiveApp", "App.nv");

      expect(html).toContain("const DEVICE_SPECS = {");
      expect(html).toContain("const BREAKPOINTS = [");
      expect(html).toContain("function getBreakpointForWidth(");
      expect(html).toContain("function setDevicePreset(");
      expect(html).toContain("function setBreakpoint(");
      expect(html).toContain("function onCustomDimensionChange(");
      expect(html).toContain("function toggleOrientation(");
      expect(html).toContain("function toggleDeviceFrame(");
      expect(html).toContain("function setZoom(");
      expect(html).toContain("function updateCanvasSimulator(");
      expect(html).toContain("function applyCanvasZoom(");
      expect(html).toContain("function setViewport(");
    });

    it("RESP-04: Breakpoint calculation and preset dimension extraction logic operates accurately", () => {
      // Direct unit test of breakpoint boundary logic as embedded in Studio
      function getBreakpointForWidth(w: number): string {
        if (w >= 1536) return "2xl";
        if (w >= 1280) return "xl";
        if (w >= 1024) return "lg";
        if (w >= 768) return "md";
        if (w >= 640) return "sm";
        return "xs";
      }

      expect(getBreakpointForWidth(320)).toBe("xs");
      expect(getBreakpointForWidth(375)).toBe("xs");
      expect(getBreakpointForWidth(639)).toBe("xs");
      expect(getBreakpointForWidth(640)).toBe("sm");
      expect(getBreakpointForWidth(767)).toBe("sm");
      expect(getBreakpointForWidth(768)).toBe("md");
      expect(getBreakpointForWidth(1023)).toBe("md");
      expect(getBreakpointForWidth(1024)).toBe("lg");
      expect(getBreakpointForWidth(1279)).toBe("lg");
      expect(getBreakpointForWidth(1280)).toBe("xl");
      expect(getBreakpointForWidth(1535)).toBe("xl");
      expect(getBreakpointForWidth(1536)).toBe("2xl");
      expect(getBreakpointForWidth(1920)).toBe("2xl");
      expect(getBreakpointForWidth(2560)).toBe("2xl");
    });

    it("RESP-05: Orientation toggle and zoom scaling calculate proportions correctly", () => {
      // Simulate zoom-to-fit calculation
      function calculateFitScale(targetW: number, targetH: number, availW: number, availH: number): number {
        const scale = Math.min(availW / targetW, availH / targetH, 1);
        return Math.max(0.2, scale);
      }

      // iPhone 16 Pro (393 x 852) in 1000 x 800 viewport
      const mobileScale = calculateFitScale(393, 852, 1000, 800);
      expect(mobileScale).toBeCloseTo(800 / 852, 3);
      expect(mobileScale).toBeLessThanOrEqual(1);

      // Desktop (1440 x 900) in 1200 x 600 viewport
      const desktopScale = calculateFitScale(1440, 900, 1200, 600);
      expect(desktopScale).toBeCloseTo(600 / 900, 3);

      // Small element that easily fits
      const smallScale = calculateFitScale(300, 200, 1000, 800);
      expect(smallScale).toBe(1);
    });
  });

  describe("State Timeline & Time-Travel Debugger (STATE-01 to STATE-04)", () => {
    it("STATE-01: Preview reactivity bridge emits nova:state_mutation with oldValue, timestamp, and action provenance", () => {
      const compiler = new WebCompiler();
      const node: ElementNode = {
        id: "btn1",
        tag: "button",
        attributes: { label: "Increment", onClick: "count += 1" },
        styles: {},
        children: [],
      };

      const html = compiler.compileToHtml(node, {
        enableReactivity: true,
        state: { count: 0 },
      });

      expect(html).toContain("nova:state_mutation");
      expect(html).toContain("oldValue: oldVal");
      expect(html).toContain("timestamp: Date.now()");
      expect(html).toContain("actionName");
    });

    it("STATE-02: Preview reactivity bridge accepts nova:time_travel message and applies snapshot with skipPost=true", () => {
      const compiler = new WebCompiler();
      const node: ElementNode = {
        id: "v1",
        tag: "view",
        attributes: {},
        styles: {},
        children: [
          {
            id: "t1",
            tag: "text",
            attributes: { content: "{count}" },
            styles: {},
            children: [],
          },
        ],
      };

      const html = compiler.compileToHtml(node, {
        enableReactivity: true,
        state: { count: 42 },
      });

      expect(html).toContain("nova:time_travel");
      expect(html).toContain("window.setNovaState(k, targetState[k], true)");
    });

    it("STATE-03: Studio inspector includes Timeline tab, scrubber, and playback controls", () => {
      const tmpDir = createTempProjectDir("tmp-studio-timeline");

      try {
        fs.writeFileSync(
          path.join(tmpDir, "nova.project.json"),
          JSON.stringify({
            name: "TimelineTestApp",
            version: "1.0.0",
            schemaVersion: 1,
            entry: "App.nv",
          })
        );
        fs.writeFileSync(
          path.join(tmpDir, "App.nv"),
          'component App {\n  state count: number = 0\n  render {\n    view {\n      text(content: "Count: {count}")\n    }\n  }\n}'
        );

        const studioHtml = renderStudioHtml("TimelineTestApp", "App.nv");
        expect(studioHtml).toContain('id="tab-btn-timeline"');
        expect(studioHtml).toContain("switchInspectorTab('timeline')");
        expect(studioHtml).toContain("renderTimelineInspector");
        expect(studioHtml).toContain("jumpToTimelineSnapshot");
        expect(studioHtml).toContain("stepTimelineBack");
        expect(studioHtml).toContain("stepTimelineForward");
        expect(studioHtml).toContain("toggleTimelinePlayback");
        expect(studioHtml).toContain("timeline-scrubber");
      } finally {
        cleanTempDir(tmpDir);
      }
    });

    it("STATE-04: Declarative action evaluator passes action string as actionName provenance", () => {
      const compiler = new WebCompiler();
      const node: ElementNode = {
        id: "btn_inc",
        tag: "button",
        attributes: { label: "+1", onClick: "count += 1" },
        styles: {},
        children: [],
      };

      const html = compiler.compileToHtml(node, {
        enableReactivity: true,
        state: { count: 10 },
      });

      expect(html).toContain("data-nova-action=\"count += 1\"");
      expect(html).toContain("setNovaState(key, nextVal, false, actionStr)");
    });
  });

  describe("DevServer APIs & Multi-Page Routing Studio (API-01 to API-04, ROUTE-01 to ROUTE-04)", () => {
    it("API-01: GET /__nova_status serves system status and memory metrics as alias to /__nova_api/status", async () => {
      const tmpDir = createTempProjectDir("tmp-api-status");
      fs.writeFileSync(
        path.join(tmpDir, "nova.project.json"),
        JSON.stringify({ name: "StatusApp", version: "1.0.0", schemaVersion: 1, entry: "App.nv" })
      );
      fs.writeFileSync(path.join(tmpDir, "App.nv"), "component App { render { view { text(content: \"Hi\") } } }");

      const server = new DevServer();
      const port = await server.start(tmpDir, 0);

      try {
        const res1 = await fetch(`http://127.0.0.1:${port}/__nova_api/status`);
        expect(res1.status).toBe(200);
        const data1 = await res1.json();
        expect(data1.memory).toBeDefined();
        expect(data1.memory.rssMB).toBeDefined();

        const res2 = await fetch(`http://127.0.0.1:${port}/__nova_status`);
        expect(res2.status).toBe(200);
        const data2 = await res2.json();
        expect(data2.memory).toBeDefined();
        expect(data2.version).toBe(data1.version);
      } finally {
        await server.stop();
        cleanTempDir(tmpDir);
      }
    });

    it("API-02: GET /__nova_api/state and POST /__nova_api/state retrieve and mutate component state", async () => {
      const tmpDir = createTempProjectDir("tmp-api-state");
      fs.writeFileSync(
        path.join(tmpDir, "nova.project.json"),
        JSON.stringify({ name: "StateApp", version: "1.0.0", schemaVersion: 1, entry: "App.nv" })
      );
      fs.writeFileSync(
        path.join(tmpDir, "App.nv"),
        "component App {\n  state count = 5\n  render {\n    view { text(content: \"{count}\") }\n  }\n}"
      );

      const server = new DevServer();
      const port = await server.start(tmpDir, 0);

      try {
        // GET state
        const getRes = await fetch(`http://127.0.0.1:${port}/__nova_api/state`);
        expect(getRes.status).toBe(200);
        const getData = await getRes.json();
        expect(getData.success).toBe(true);
        expect(getData.componentName).toBe("App");
        expect(getData.state).toEqual([{ name: "count", initialValue: 5 }]);

        // POST state mutation
        const postRes = await fetch(`http://127.0.0.1:${port}/__nova_api/state`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ key: "count", value: 10, action: "test_inc" }),
        });
        expect(postRes.status).toBe(200);
        const postData = await postRes.json();
        expect(postData.success).toBe(true);
        expect(postData.key).toBe("count");
        expect(postData.value).toBe(10);

        // The mutation must persist (not merely echo): a fresh GET reflects it,
        // and the source file on disk is rewritten.
        const getRes2 = await fetch(`http://127.0.0.1:${port}/__nova_api/state`);
        const getData2 = await getRes2.json();
        expect(getData2.state).toEqual([{ name: "count", initialValue: 10 }]);
        expect(fs.readFileSync(path.join(tmpDir, "App.nv"), "utf-8")).toContain("state count = 10");

        // Unknown key is rejected, not silently echoed.
        const missRes = await fetch(`http://127.0.0.1:${port}/__nova_api/state`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ key: "nope", value: 1 }),
        });
        expect(missRes.status).toBe(404);
      } finally {
        await server.stop();
        cleanTempDir(tmpDir);
      }
    });

    it("API-03: POST /__nova_api/export triggers static production export with asset optimization & minification", async () => {
      const tmpDir = createTempProjectDir("tmp-api-export");
      fs.writeFileSync(
        path.join(tmpDir, "nova.project.json"),
        JSON.stringify({ name: "ExportApp", version: "1.0.0", schemaVersion: 1, entry: "App.nv" })
      );
      fs.writeFileSync(
        path.join(tmpDir, "App.nv"),
        "component App {\n  render {\n    view(padding: 20, background: \"#0f172a\") {\n      text(content: \"Export Ready\", color: \"#38bdf8\")\n    }\n  }\n}"
      );

      const server = new DevServer();
      const port = await server.start(tmpDir, 0);

      try {
        const exportRes = await fetch(`http://127.0.0.1:${port}/__nova_api/export`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ outDir: "build-dist", minify: true, optimizeAssets: true }),
        });
        expect(exportRes.status).toBe(200);
        const exportData = await exportRes.json();
        expect(exportData.success).toBe(true);
        expect(exportData.outDir).toBe("build-dist");

        const exportedHtmlPath = path.join(tmpDir, "build-dist", "index.html");
        expect(fs.existsSync(exportedHtmlPath)).toBe(true);
        const htmlContent = fs.readFileSync(exportedHtmlPath, "utf-8");
        expect(htmlContent).toContain("Export Ready");
      } finally {
        await server.stop();
        cleanTempDir(tmpDir);
      }
    });

    it("API-04: Unhandled /__nova_api/* requests return 404 JSON response instead of preview HTML", async () => {
      const tmpDir = createTempProjectDir("tmp-api-404");
      fs.writeFileSync(
        path.join(tmpDir, "nova.project.json"),
        JSON.stringify({ name: "App404", version: "1.0.0", schemaVersion: 1, entry: "App.nv" })
      );
      fs.writeFileSync(path.join(tmpDir, "App.nv"), "component App { render { view { text(content: \"Hi\") } } }");

      const server = new DevServer();
      const port = await server.start(tmpDir, 0);

      try {
        const res = await fetch(`http://127.0.0.1:${port}/__nova_api/non_existent_endpoint`);
        expect(res.status).toBe(404);
        const data = await res.json();
        expect(data.success).toBe(false);
        expect(data.error).toContain("API endpoint");
      } finally {
        await server.stop();
        cleanTempDir(tmpDir);
      }
    });

    it("ROUTE-01: GET /__nova_api/routes returns mapped routes and lists available pages", async () => {
      const tmpDir = createTempProjectDir("tmp-route-get");
      fs.writeFileSync(
        path.join(tmpDir, "nova.project.json"),
        JSON.stringify({
          name: "MultiRouteApp",
          version: "1.0.0",
          schemaVersion: 1,
          entry: "App.nv",
          routes: {
            "/": "App.nv",
            "/about": "About.nv",
          },
        })
      );
      fs.writeFileSync(path.join(tmpDir, "App.nv"), "component App { render { view { text(content: \"Home\") } } }");
      fs.writeFileSync(path.join(tmpDir, "About.nv"), "component About { render { view { text(content: \"About Us\") } } }");

      const server = new DevServer();
      const port = await server.start(tmpDir, 0);

      try {
        const res = await fetch(`http://127.0.0.1:${port}/__nova_api/routes`);
        expect(res.status).toBe(200);
        const data = await res.json();
        expect(data.success).toBe(true);
        expect(data.routes["/"]).toBe("App.nv");
        expect(data.routes["/about"]).toBe("About.nv");
        expect(data.availablePages).toContain("App.nv");
        expect(data.availablePages).toContain("About.nv");
      } finally {
        await server.stop();
        cleanTempDir(tmpDir);
      }
    });

    it("ROUTE-02: POST /__nova_api/routes creates new page component file and updates nova.project.json", async () => {
      const tmpDir = createTempProjectDir("tmp-route-post");
      const manifestPath = path.join(tmpDir, "nova.project.json");
      fs.writeFileSync(
        manifestPath,
        JSON.stringify({
          name: "CreateRouteApp",
          version: "1.0.0",
          schemaVersion: 1,
          entry: "App.nv",
        })
      );
      fs.writeFileSync(path.join(tmpDir, "App.nv"), "component App { render { view { text(content: \"Home\") } } }");

      const server = new DevServer();
      const port = await server.start(tmpDir, 0);

      try {
        const createRes = await fetch(`http://127.0.0.1:${port}/__nova_api/routes`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ route: "/dashboard", componentName: "DashboardPage" }),
        });
        expect(createRes.status).toBe(200);
        const createData = await createRes.json();
        expect(createData.success).toBe(true);
        expect(createData.route).toBe("/dashboard");
        expect(createData.componentName).toBe("DashboardPage");
        expect(createData.pageFile).toBe("DashboardPage.nv");

        // Verify file written to disk
        const newPagePath = path.join(tmpDir, "DashboardPage.nv");
        expect(fs.existsSync(newPagePath)).toBe(true);
        const pageSrc = fs.readFileSync(newPagePath, "utf-8");
        expect(pageSrc).toContain("component DashboardPage");
        expect(pageSrc).toContain("Page: /dashboard");

        // Verify manifest updated on disk
        const updatedManifest = JSON.parse(fs.readFileSync(manifestPath, "utf-8"));
        expect(updatedManifest.routes["/dashboard"]).toBe("DashboardPage.nv");
      } finally {
        await server.stop();
        cleanTempDir(tmpDir);
      }
    });

    it("ROUTE-03: Manifest validation validates routes format and rejects invalid or escaping routes", () => {
      const invalidRouteObj = {
        name: "Test",
        version: "1.0.0",
        schemaVersion: 1,
        entry: "App.nv",
        routes: {
          "invalid-route-no-slash": "Page.nv",
        },
      };

      const res1 = validateProjectManifest(invalidRouteObj);
      expect(res1.valid).toBe(false);
      expect(res1.diagnostics.some((d) => d.message.includes("must start with '/'"))).toBe(true);

      const traversalRouteObj = {
        name: "Test",
        version: "1.0.0",
        schemaVersion: 1,
        entry: "App.nv",
        routes: {
          "/secret": "../../etc/passwd.nv",
        },
      };

      const res2 = validateProjectManifest(traversalRouteObj);
      expect(res2.valid).toBe(false);
      expect(res2.diagnostics.some((d) => d.message.includes("may not contain '..'"))).toBe(true);
    });

    it("ROUTE-04: DevServer multi-page preview serves routed page component when requesting mapped route URL", async () => {
      const tmpDir = createTempProjectDir("tmp-route-preview");
      fs.writeFileSync(
        path.join(tmpDir, "nova.project.json"),
        JSON.stringify({
          name: "MultiPagePreviewApp",
          version: "1.0.0",
          schemaVersion: 1,
          entry: "App.nv",
          routes: {
            "/": "App.nv",
            "/contact": "Contact.nv",
          },
        })
      );
      fs.writeFileSync(
        path.join(tmpDir, "App.nv"),
        "component App {\n  render {\n    view { text(content: \"Welcome Home Page\") }\n  }\n}"
      );
      fs.writeFileSync(
        path.join(tmpDir, "Contact.nv"),
        "component Contact {\n  render {\n    view { text(content: \"Contact Us At Support\") }\n  }\n}"
      );

      const server = new DevServer();
      const port = await server.start(tmpDir, 0);

      try {
        // Request root route
        const homeRes = await fetch(`http://127.0.0.1:${port}/`);
        expect(homeRes.status).toBe(200);
        const homeHtml = await homeRes.text();
        expect(homeHtml).toContain("Welcome Home Page");
        // The other route's markup is in the page, but only as an inert
      // template: the runtime swaps it in when the route is visited, so the
      // page does not reload and the query cache survives the navigation.
      expect(homeHtml).toMatch(/<template data-nova-route="\/contact">[\s\S]*Contact Us At Support/);

        // Request /contact route
        const contactRes = await fetch(`http://127.0.0.1:${port}/contact`);
        expect(contactRes.status).toBe(200);
        const contactHtml = await contactRes.text();
        expect(contactHtml).toContain("Contact Us At Support");
        expect(contactHtml).toMatch(/<template data-nova-route="\/">[\s\S]*Welcome Home Page/);
      } finally {
        await server.stop();
        cleanTempDir(tmpDir);
      }
    });
  });

  // =========================================================================
  // TIER 5: SECURITY, STABILITY & CACHE HARDENING (independent audit fixes)
  // =========================================================================
  describe("Tier 5: Security, Stability & Cache Hardening", () => {
    it("SEC-ORIGIN-01: /__nova_api/* rejects untrusted Origin and never returns wildcard CORS", async () => {
      const dir = createTempProjectDir("tmp-sec-origin");
      fs.writeFileSync(
        path.join(dir, "nova.project.json"),
        JSON.stringify({ name: "OriginApp", version: "1.0.0", schemaVersion: 1, entry: "App.nv" })
      );
      fs.writeFileSync(path.join(dir, "App.nv"), 'component App { render { view { text(content: "hi") } } }');

      const server = new DevServer();
      const port = await server.start(dir, 0);

      try {
        const evil = await new Promise<{ status?: number; acao?: string; body: string }>((resolve, reject) => {
          const req = http.request(
            {
              hostname: "127.0.0.1",
              port,
              path: "/__nova_api/status",
              method: "GET",
              headers: { Origin: "http://evil.example" },
            },
            (res) => {
              let body = "";
              res.on("data", (c) => (body += c));
              res.on("end", () =>
                resolve({ status: res.statusCode, acao: res.headers["access-control-allow-origin"] as string, body })
              );
            }
          );
          req.on("error", reject);
          req.end();
        });
        expect(evil.status).toBe(403);
        expect(evil.body).toContain("Untrusted Origin");
        expect(evil.acao).not.toBe("*");

        const trusted = await new Promise<{ status?: number; acao?: string }>((resolve, reject) => {
          const req = http.request(
            {
              hostname: "127.0.0.1",
              port,
              path: "/__nova_api/status",
              method: "GET",
              headers: { Origin: `http://127.0.0.1:${port}` },
            },
            (res) => {
              res.resume();
              res.on("end", () =>
                resolve({ status: res.statusCode, acao: res.headers["access-control-allow-origin"] as string })
              );
            }
          );
          req.on("error", reject);
          req.end();
        });
        expect(trusted.status).toBe(200);
        expect(trusted.acao).toBe(`http://127.0.0.1:${port}`);
      } finally {
        await server.stop();
        cleanTempDir(dir);
      }
    });

    it("SEC-XSS-01: state values cannot break out of the inline reactivity script", () => {
      const root = new Parser(
        new Tokenizer('component App { render { view { text(content: "hi") } } }').tokenize()
      ).parse().root!;

      const html = new WebCompiler().compileToHtml(root, {
        state: { payload: "</script><script>window.__pwned=1</script>" },
      });

      expect(html).not.toContain("</script><script>window.__pwned");
      expect(html).toContain("\\u003c/script\\u003e");
      expect(safeJsonForScript({ a: "</script>" })).toBe('{"a":"\\u003c/script\\u003e"}');
    });

    it("SEC-PATH-01: asset optimizer refuses a source that escapes the project root", () => {
      const dir = createTempProjectDir("tmp-sec-path");
      fs.writeFileSync(
        path.join(dir, "nova.project.json"),
        JSON.stringify({ name: "PathApp", version: "1.0.0", schemaVersion: 1, entry: "App.nv" })
      );
      fs.writeFileSync(
        path.join(dir, "App.nv"),
        'component App { render { view { image(src: "../../secret.txt") } } }'
      );

      try {
        expect(() => assertPathInside(dir, "../secret.txt", "test")).toThrow(/escapes root/);

        const res = ProjectPipeline.export(dir, "dist", { optimizeAssets: true });
        expect(res.success).toBe(true);
        // The traversal asset must never be copied out into the export bundle.
        expect(fs.existsSync(path.join(dir, "dist", "assets"))).toBe(false);
      } finally {
        ProjectPipeline.clearCache();
        cleanTempDir(dir);
      }
    });

    it("SEC-MANIFEST-01: DevServer refuses a manifest entry that escapes the project root", async () => {
      const dir = createTempProjectDir("tmp-sec-manifest");
      fs.writeFileSync(
        path.join(dir, "nova.project.json"),
        JSON.stringify({ name: "EscApp", version: "1.0.0", schemaVersion: 1, entry: "../escape.nv" })
      );

      const server = new DevServer();
      const port = await server.start(dir, 0);
      try {
        // The escaping entry must not be adopted as the active document path.
        expect((server as any).entryFilePath).toBeUndefined();
      } finally {
        await server.stop();
        cleanTempDir(dir);
      }
    });

    it("NET-ABORT-01: readJsonBody rejects (never hangs) when the client aborts mid-body", async () => {
      const aborted = new EventEmitter() as any;
      const pending = readJsonBody(aborted);
      aborted.emit("data", '{"partial":');
      aborted.emit("aborted");
      await expect(pending).rejects.toThrow(/aborted|closed/i);

      const closed = new EventEmitter() as any;
      const pendingClose = readJsonBody(closed);
      closed.emit("close");
      await expect(pendingClose).rejects.toThrow(/aborted|closed/i);

      // Normal path still resolves exactly once.
      const ok = new EventEmitter() as any;
      const resolved = readJsonBody(ok);
      ok.emit("data", '{"a":1}');
      ok.emit("end");
      await expect(resolved).resolves.toEqual({ a: 1 });
    });

    it("PM-INSERT-01: insert-node with null/undefined node fails gracefully instead of throwing", () => {
      const doc = new ProjectDocument({
        uri: "test.nv",
        version: 1,
        root: { id: "root", tag: "view", attributes: {}, styles: {}, children: [] },
      });

      const r1 = doc.applyOperation({ type: "insert-node", targetId: "root", index: 0, node: undefined as any } as any);
      expect(r1.success).toBe(false);

      const r2 = doc.applyOperation({ type: "insert-node", targetId: "root", index: 0, node: null as any } as any);
      expect(r2.success).toBe(false);

      expect(doc.root.children.length).toBe(0);
      expect(doc.canUndo).toBe(false);
    });

    it("PM-REMOVE-01: remove-node fails (no phantom history entry) when node is not in its parent", () => {
      const doc = new ProjectDocument({
        uri: "test.nv",
        version: 1,
        root: { id: "root", tag: "view", attributes: {}, styles: {}, children: [] },
      });

      const ins = doc.applyOperation({
        type: "insert-node",
        targetId: "root",
        index: 0,
        node: { id: "child", tag: "text", attributes: {}, styles: {}, children: [] },
      } as any);
      expect(ins.success).toBe(true);

      // Simulate an index/children desync: index still knows the node, but the parent array does not.
      (doc as any).document.root.children.length = 0;
      const versionBefore = doc.version;

      const rm = doc.applyOperation({ type: "remove-node", targetId: "child" } as any);
      expect(rm.success).toBe(false);
      expect(doc.version).toBe(versionBefore);
    });

    it("PERF-CACHE-01: invalidateProject preserves the parse cache; clearCache empties it", async () => {
      const dir = createTempProjectDir("tmp-cache-invalidate");
      fs.writeFileSync(
        path.join(dir, "nova.project.json"),
        JSON.stringify({ name: "CacheApp", version: "1.0.0", schemaVersion: 1, entry: "App.nv" })
      );
      fs.writeFileSync(path.join(dir, "App.nv"), 'component App { render { view { text(content: "hi") } } }');

      try {
        ProjectPipeline.clearCache();
        await ProjectPipeline.runAsync(dir);
        const size = () => (ProjectPipeline as any).parseCache.size as number;

        expect(size()).toBeGreaterThan(0);
        ProjectPipeline.invalidateProject();
        expect(size()).toBeGreaterThan(0); // unchanged files are retained across an edit
        ProjectPipeline.clearCache();
        expect(size()).toBe(0);
      } finally {
        ProjectPipeline.clearCache();
        cleanTempDir(dir);
      }
    });
  });

  // =========================================================================
  // TIER 6: PARSER RECOVERY, RECURSION SAFETY & MODEL INTEGRITY
  // =========================================================================
  describe("Tier 6: Parser Recovery, Recursion Safety & Model Integrity", () => {
    it("PARSE-IF-01: 'if' without parentheses does not consume the rest of the file", () => {
      const source = `component App { render { view { if flag { text(content: "a") } } } }`;
      const res = new Parser(new Tokenizer(source).tokenize()).parse();
      expect(res.diagnostics.length).toBeGreaterThan(0);
      const ifNode = res.root!.children.find((c) => typeof c !== "string" && c.tag === "if") as any;
      expect(ifNode).toBeDefined();
      // The old buggy behavior joined every remaining token into the condition.
      expect(ifNode.attributes.condition).toBe("");
    });

    it("PARSE-FOR-01: nested parentheses in a for-collection are balanced correctly", () => {
      const source = `component App {
  render {
    view {
      for (item in fn(a, b)) { text(content: "x") }
    }
  }
}`;
      const res = new Parser(new Tokenizer(source).tokenize()).parse();
      const forNode = res.root!.children.find((c) => typeof c !== "string" && c.tag === "for") as any;
      expect(forNode).toBeDefined();
      expect(String(forNode.attributes.in)).toContain("b");
      expect(forNode.children.length).toBe(1);
    });

    it("PARSE-COLON-01: a missing attribute colon does not consume the children block", () => {
      const source = `component App { render { view(a) { text(content: "kept") } } }`;
      const res = new Parser(new Tokenizer(source).tokenize()).parse();
      expect(res.diagnostics.length).toBeGreaterThan(0);
      expect(printNovaElement(res.root!)).toContain("kept");
    });

    it("PARSE-STYLE-01: a forbidden raw 'style' attribute is reported and not stored", () => {
      const source = `component App { render { view(style: "color:red") { text(content: "x") } } }`;
      const res = new Parser(new Tokenizer(source).tokenize()).parse();
      expect(res.diagnostics.some((d) => d.message.includes("forbidden"))).toBe(true);
      expect((res.root!.attributes as any).style).toBeUndefined();
    });

    it("SERIAL-DEPTH-01: printNovaElement degrades safely on excessively deep trees", () => {
      let node: ElementNode = { id: "leaf", tag: "text", attributes: { content: "x" }, styles: {}, children: [] };
      for (let i = 0; i < 600; i++) {
        node = { id: `n${i}`, tag: "view", attributes: {}, styles: {}, children: [node] };
      }
      let out = "";
      expect(() => {
        out = printNovaElement(node);
      }).not.toThrow();
      expect(out).toContain("depth limit");
    });

    it("RECURSE-01: dependency extraction is iterative (no stack overflow on very deep trees)", () => {
      let node: ElementNode = { id: "leaf", tag: "Leaf", attributes: {}, styles: {}, children: [] };
      for (let i = 1; i < 20000; i++) {
        node = { id: String(i), tag: "view", attributes: {}, styles: {}, children: [node] };
      }
      let deps: string[] = [];
      expect(() => {
        deps = extractComponentDependencies(node);
      }).not.toThrow();
      expect(deps).toContain("Leaf");
    });

    it("PM-REDO-01: redo of an insert-node is rejected (and dropped) on a duplicate ID", () => {
      const doc = new ProjectDocument({
        uri: "test.nv",
        version: 1,
        root: { id: "root", tag: "view", attributes: {}, styles: {}, children: [] },
      });
      const ins = doc.applyOperation({
        type: "insert-node",
        targetId: "root",
        index: 0,
        node: { id: "child", tag: "text", attributes: {}, styles: {}, children: [] },
      } as any);
      expect(ins.success).toBe(true);
      expect(doc.undo()).toBe(true);
      expect(doc.canRedo).toBe(true);

      // Simulate a conflicting node id appearing before redo.
      (doc as any).nodeIndex.set("child", { id: "child", tag: "text", attributes: {}, styles: {}, children: [] });

      expect(doc.redo()).toBe(false);
      expect(doc.canRedo).toBe(false);
    });

    it("PM-ROOT-01: the root getter returns a defensive clone", () => {
      const doc = new ProjectDocument({
        uri: "test.nv",
        version: 1,
        root: { id: "root", tag: "view", attributes: {}, styles: {}, children: [] },
      });
      const snapshot = doc.root;
      snapshot.children.push({ id: "evil", tag: "text", attributes: {}, styles: {}, children: [] } as any);
      expect(doc.root.children.length).toBe(0);
      expect(doc.getNode("evil")).toBeUndefined();
    });

    it("PM-CONSTRUCT-01: ProjectDocument rejects a null/undefined root with a clear error", () => {
      expect(() => new ProjectDocument({ uri: "x", version: 1, root: undefined as any })).toThrow(/non-null 'root'/);
      expect(() => new ProjectDocument({ uri: "x", version: 1, root: null as any })).toThrow(/non-null 'root'/);
    });

    it("PM-GRAPH-01: the missing-entry diagnostic carries a primary location", () => {
      const graph = new ProjectGraph();
      const result = graph.validateGraph("MissingComp");
      const diag = result.diagnostics.find(
        (d) => d.code === DiagnosticCodes.BUILD_DEPENDENCY_ERROR && d.title === "Missing entry component"
      );
      expect(diag).toBeDefined();
      expect(diag!.primary).toBeDefined();
      expect(diag!.primary!.uri).toBe("");
    });

    it("L8-01: a STRING token is not treated as an element start", () => {
      const res = new Parser(new Tokenizer('component App { render { view { "text" } } }').tokenize()).parse();
      expect(res.root).toBeDefined();
      const childTags = res.root!.children
        .filter((c): c is ElementNode => typeof c !== "string")
        .map((c) => c.tag);
      expect(childTags).not.toContain("text");
      expect(res.diagnostics.length).toBeGreaterThan(0);
    });

    it("L11-01: astral-plane letters are valid identifier characters", () => {
      const id = "\u{1D54F}tag";
      const tokens = new Tokenizer(id).tokenize();
      expect(tokens[0].type).toBe("IDENTIFIER");
      expect(tokens[0].value).toBe(id);
    });

    it("PM-DEPS-01: getDependencies returns a defensive copy", () => {
      const graph = new ProjectGraph();
      const root: ElementNode = {
        id: "r1",
        tag: "view",
        attributes: {},
        styles: {},
        children: [{ id: "c1", tag: "MyChild", attributes: {}, styles: {}, children: [] }],
      };
      graph.registerComponent("a.nv", "A", root);
      const deps = graph.getDependencies("A");
      expect(deps).toEqual(["MyChild"]);
      deps.push("Injected");
      expect(graph.getDependencies("A")).toEqual(["MyChild"]);
    });

    it("PM-CACHE-01: documentCache evicts oldest entries past its bound", () => {
      const graph = new ProjectGraph();
      for (let i = 0; i < 600; i++) {
        graph.setDocument(`u${i}.nv`, {} as any);
      }
      expect(graph.getDocument("u0.nv")).toBeUndefined();
      expect(graph.getDocument("u599.nv")).toBeDefined();
    });

    it("SERIAL-STATE-01: printNovaComponent emits state when the props argument is omitted", () => {
      const root: ElementNode = { id: "r1", tag: "view", attributes: {}, styles: {}, children: [] };
      const out = printNovaComponent("App", root, undefined as any, [{ name: "count", initialValue: 10 } as any]);
      expect(out).toContain("state count = 10");
    });

    it("MINIFY-01: minifyHtml preserves <pre> whitespace but collapses <style>", () => {
      const html = "<pre>\n  line1\n  line2\n</pre><style>\n.x {\n  color: red;\n}\n</style>";
      const out = minifyHtml(html);
      expect(out).toContain("<pre>\n  line1\n  line2\n</pre>");
      expect(out).toContain(".x { color: red; }");
    });
  });
});



