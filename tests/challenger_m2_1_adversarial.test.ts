/**
 * Challenger 1 Adversarial Stress Test Suite for Milestone 2 (@nova/project-model)
 *
 * Designed to empirically stress-test:
 * 1. Deep cyclic subtree insertions, mutual recursion, and self-referential trees.
 * 2. Defensive traversal defaults for missing/undefined children, attributes, and styles.
 * 3. Bounded undoStack/redoStack memory limits and history eviction invariants.
 * 4. Massive component dependency graphs, rename cascades, and zombie symbol elimination.
 * 5. High-volume randomized document operation bursts (500+ ops) with structural invariants.
 */

import { describe, it, expect } from "vitest";
import {
  ProjectDocument,
  DocumentModel,
  ElementNode,
  ProjectGraph,
  extractComponentDependencies,
  validateProjectManifest,
  DocumentOperation,
} from "@nova/project-model";
import { DiagnosticCodes } from "@nova/diagnostics";
import { CancellationTokenSource, CancellationError } from "@nova/core";

// Helper to construct a minimal valid DocumentModel
function makeDocModel(rootTag = "view", rootId = "root-1"): DocumentModel {
  return {
    uri: "test://main.nv",
    version: 1,
    root: {
      id: rootId,
      tag: rootTag,
      attributes: { title: "Main" },
      styles: { width: "100%" },
      children: [],
    },
  };
}

describe("Milestone 2 Adversarial Challenge Suite (@nova/project-model)", () => {
  // =========================================================================
  // 1. CYCLE DETECTION & RECURSION RESISTANCE (F-PM-1, F-PM-4)
  // =========================================================================
  describe("Adversarial Cyclic Subtree & Recursion Stress", () => {
    it("rejects direct self-cycle on insert-node operation without throwing unhandled error", () => {
      const doc = new ProjectDocument(makeDocModel());
      const selfLoopNode: ElementNode = {
        id: "loop-node",
        tag: "view",
        attributes: {},
        styles: {},
        children: [],
      };
      selfLoopNode.children.push(selfLoopNode);

      const result = doc.applyOperation({
        type: "insert-node",
        id: "op-1",
        targetId: "root-1",
        index: 0,
        node: selfLoopNode,
        timestamp: Date.now(),
      });

      expect(result.success).toBe(false);
      expect(result.error).toMatch(/Cycle detected/i);
      expect(result.diagnosticCode).toBe(DiagnosticCodes.LANG_INVALID_NESTING);
      expect(result.revision).toBe(1); // Revision unchanged on failure
      expect(doc.version).toBe(1);
      expect(doc.root.children.length).toBe(0);
      expect(doc.canUndo).toBe(false);
    });

    it("rejects mutual 2-node cycle in incoming subtree during insert-node", () => {
      const doc = new ProjectDocument(makeDocModel());
      const nodeA: ElementNode = {
        id: "node-a",
        tag: "box",
        attributes: {},
        styles: {},
        children: [],
      };
      const nodeB: ElementNode = {
        id: "node-b",
        tag: "box",
        attributes: {},
        styles: {},
        children: [],
      };
      nodeA.children.push(nodeB);
      nodeB.children.push(nodeA);

      const result = doc.applyOperation({
        type: "insert-node",
        id: "op-mutual",
        targetId: "root-1",
        index: 0,
        node: nodeA,
        timestamp: Date.now(),
      });

      expect(result.success).toBe(false);
      expect(result.error).toMatch(/Cycle detected/i);
      expect(result.diagnosticCode).toBe(DiagnosticCodes.LANG_INVALID_NESTING);
      expect(doc.root.children.length).toBe(0);
    });

    it("rejects deep 50-node circular ring in incoming subtree during insert-node", () => {
      const doc = new ProjectDocument(makeDocModel());
      const ringNodes: ElementNode[] = [];
      const RING_SIZE = 50;

      for (let i = 0; i < RING_SIZE; i++) {
        ringNodes.push({
          id: `ring-${i}`,
          tag: "view",
          attributes: {},
          styles: {},
          children: [],
        });
      }

      for (let i = 0; i < RING_SIZE; i++) {
        ringNodes[i].children.push(ringNodes[(i + 1) % RING_SIZE]);
      }

      const result = doc.applyOperation({
        type: "insert-node",
        id: "op-ring",
        targetId: "root-1",
        index: 0,
        node: ringNodes[0],
        timestamp: Date.now(),
      });

      expect(result.success).toBe(false);
      expect(result.error).toMatch(/Cycle detected/i);
      expect(result.diagnosticCode).toBe(DiagnosticCodes.LANG_INVALID_NESTING);
      expect(doc.root.children.length).toBe(0);
      expect(doc.getNode("ring-0")).toBeUndefined();
    });

    it("rejects cycle embedded deeply inside a valid non-cyclic branch", () => {
      const doc = new ProjectDocument(makeDocModel());
      const subRoot: ElementNode = {
        id: "valid-subroot",
        tag: "container",
        attributes: {},
        styles: {},
        children: [
          { id: "child-1", tag: "text", attributes: {}, styles: {}, children: [] },
          { id: "child-2", tag: "view", attributes: {}, styles: {}, children: [] },
        ],
      };

      const hiddenCycleA: ElementNode = { id: "hc-a", tag: "view", attributes: {}, styles: {}, children: [] };
      const hiddenCycleB: ElementNode = { id: "hc-b", tag: "view", attributes: {}, styles: {}, children: [] };
      hiddenCycleA.children.push(hiddenCycleB);
      hiddenCycleB.children.push(hiddenCycleA);

      (subRoot.children[1] as ElementNode).children.push(hiddenCycleA);

      const result = doc.applyOperation({
        type: "insert-node",
        id: "op-hidden-cycle",
        targetId: "root-1",
        index: 0,
        node: subRoot,
        timestamp: Date.now(),
      });

      expect(result.success).toBe(false);
      expect(result.error).toMatch(/Cycle detected/i);
      expect(doc.getNode("valid-subroot")).toBeUndefined();
      expect(doc.getNode("hc-a")).toBeUndefined();
    });

    it("rejects move-node operations that attempt to create parent-child cycles", () => {
      const doc = new ProjectDocument(makeDocModel());
      // Setup hierarchy: root -> parent -> child -> grandchild
      doc.applyOperation({
        type: "insert-node",
        id: "op-p",
        targetId: "root-1",
        index: 0,
        node: { id: "node-p", tag: "view", attributes: {}, styles: {}, children: [] },
        timestamp: Date.now(),
      });
      doc.applyOperation({
        type: "insert-node",
        id: "op-c",
        targetId: "node-p",
        index: 0,
        node: { id: "node-c", tag: "view", attributes: {}, styles: {}, children: [] },
        timestamp: Date.now(),
      });
      doc.applyOperation({
        type: "insert-node",
        id: "op-gc",
        targetId: "node-c",
        index: 0,
        node: { id: "node-gc", tag: "view", attributes: {}, styles: {}, children: [] },
        timestamp: Date.now(),
      });

      // Attempt 1: Move parent into itself
      const moveSelf = doc.applyOperation({
        type: "move-node",
        id: "m-self",
        targetId: "node-p",
        newParentId: "node-p",
        newIndex: 0,
        timestamp: Date.now(),
      });
      expect(moveSelf.success).toBe(false);
      expect(moveSelf.error).toMatch(/Cannot move node 'node-p' into itself/i);

      // Attempt 2: Move parent into its child
      const moveChild = doc.applyOperation({
        type: "move-node",
        id: "m-child",
        targetId: "node-p",
        newParentId: "node-c",
        newIndex: 0,
        timestamp: Date.now(),
      });
      expect(moveChild.success).toBe(false);
      expect(moveChild.error).toMatch(/Cannot move node 'node-p' into itself or its descendant/i);

      // Attempt 3: Move parent into its grandchild
      const moveGrandchild = doc.applyOperation({
        type: "move-node",
        id: "m-gc",
        targetId: "node-p",
        newParentId: "node-gc",
        newIndex: 0,
        timestamp: Date.now(),
      });
      expect(moveGrandchild.success).toBe(false);
      expect(moveGrandchild.error).toMatch(/Cannot move node 'node-p' into itself or its descendant/i);

      // Attempt 4: Move root node
      const moveRoot = doc.applyOperation({
        type: "move-node",
        id: "m-root",
        targetId: "root-1",
        newParentId: "node-gc",
        newIndex: 0,
        timestamp: Date.now(),
      });
      expect(moveRoot.success).toBe(false);
      expect(moveRoot.error).toMatch(/Cannot move (root node|node 'root-1' into itself)/i);
    });

    it("extractComponentDependencies terminates safely on circular and DAG element trees", () => {
      // Tree with mutual recursion: NodeA <CompX> -> NodeB <CompY> -> NodeA
      const nodeA: ElementNode = { id: "na", tag: "CompX", attributes: {}, styles: {}, children: [] };
      const nodeB: ElementNode = { id: "nb", tag: "CompY", attributes: {}, styles: {}, children: [] };
      nodeA.children.push(nodeB);
      nodeB.children.push(nodeA);

      const deps = extractComponentDependencies(nodeA);
      expect(deps).toContain("CompX");
      expect(deps).toContain("CompY");
      expect(deps.length).toBe(2);

      // Tree with self loop
      const selfLoop: ElementNode = { id: "sl", tag: "SelfLoop", attributes: {}, styles: {}, children: [] };
      selfLoop.children.push(selfLoop);
      const selfDeps = extractComponentDependencies(selfLoop);
      expect(selfDeps).toEqual(["SelfLoop"]);

      // Diamond DAG where both children share reference to the same sub-element
      const sharedLeaf: ElementNode = { id: "leaf", tag: "SharedButton", attributes: {}, styles: {}, children: [] };
      const branch1: ElementNode = { id: "b1", tag: "view", attributes: {}, styles: {}, children: [sharedLeaf] };
      const branch2: ElementNode = { id: "b2", tag: "view", attributes: {}, styles: {}, children: [sharedLeaf] };
      const diamondRoot: ElementNode = { id: "droot", tag: "App", attributes: {}, styles: {}, children: [branch1, branch2] };

      const diamondDeps = extractComponentDependencies(diamondRoot);
      expect(diamondDeps).toContain("App");
      expect(diamondDeps).toContain("SharedButton");
      expect(diamondDeps.length).toBe(2);
    });

    it("ProjectDocument constructor throws cleanly when initialized with a cyclic tree", () => {
      const cyclicRoot: ElementNode = {
        id: "croot",
        tag: "view",
        attributes: {},
        styles: {},
        children: [],
      };
      cyclicRoot.children.push(cyclicRoot);

      expect(() => new ProjectDocument({ uri: "c.nv", version: 1, root: cyclicRoot })).toThrow(
        /Cycle detected in initial document tree at node 'croot'/
      );
    });
  });

  // =========================================================================
  // 2. DEFENSIVE TRAVERSAL & MALFORMED AST RESILIENCE (F-PM-2)
  // =========================================================================
  describe("Defensive Traversal on Missing / Undefined Node Properties", () => {
    it("handles initial root node with undefined/missing children, attributes, and styles", () => {
      const bareRoot = {
        id: "bare-root",
        tag: "view",
      } as unknown as ElementNode;

      const doc = new ProjectDocument({
        uri: "bare.nv",
        version: 1,
        root: bareRoot,
      });

      expect(doc.root.id).toBe("bare-root");
      expect(Array.isArray(doc.root.children)).toBe(true);
      expect(doc.root.children.length).toBe(0);
      expect(typeof doc.root.attributes).toBe("object");
      expect(typeof doc.root.styles).toBe("object");
      expect(doc.getNode("bare-root")?.id).toBe("bare-root");
    });

    it("safely inserts and traverses nodes having missing children, attributes, or styles", () => {
      const doc = new ProjectDocument(makeDocModel());

      // Node without children, attributes, or styles
      const bareChild = {
        id: "bare-child",
        tag: "button",
      } as unknown as ElementNode;

      const res = doc.applyOperation({
        type: "insert-node",
        id: "op-insert-bare",
        targetId: "root-1",
        index: 0,
        node: bareChild,
        timestamp: Date.now(),
      });

      expect(res.success).toBe(true);
      const retrieved = doc.getNode("bare-child");
      expect(retrieved).toBeDefined();
      expect(Array.isArray(retrieved?.children)).toBe(true);
      expect(retrieved?.attributes).toEqual({});
      expect(retrieved?.styles).toEqual({});

      // Now set property and style on this bare child
      const setProp = doc.applyOperation({
        type: "set-property",
        id: "op-set-prop",
        targetId: "bare-child",
        key: "disabled",
        value: true,
        timestamp: Date.now(),
      });
      expect(setProp.success).toBe(true);
      expect(doc.getNode("bare-child")?.attributes.disabled).toBe(true);

      const setStyle = doc.applyOperation({
        type: "set-style",
        id: "op-set-style",
        targetId: "bare-child",
        property: "color",
        value: "red",
        timestamp: Date.now(),
      });
      expect(setStyle.success).toBe(true);
      expect(doc.getNode("bare-child")?.styles.color).toBe("red");
    });

    it("safely tolerates null and undefined items in children arrays during traversal", () => {
      const doc = new ProjectDocument(makeDocModel());

      const messyNode = {
        id: "messy-parent",
        tag: "view",
        attributes: {},
        styles: {},
        children: [
          null,
          undefined,
          "Text child",
          { id: "clean-child", tag: "text", attributes: {}, styles: {}, children: [] },
        ] as any,
      } as ElementNode;

      const res = doc.applyOperation({
        type: "insert-node",
        id: "op-messy",
        targetId: "root-1",
        index: 0,
        node: messyNode,
        timestamp: Date.now(),
      });

      expect(res.success).toBe(true);
      expect(doc.getNode("messy-parent")).toBeDefined();
      expect(doc.getNode("clean-child")).toBeDefined();
    });

    it("extractComponentDependencies gracefully ignores null, non-objects, and missing children", () => {
      expect(extractComponentDependencies(null as any)).toEqual([]);
      expect(extractComponentDependencies(undefined as any)).toEqual([]);
      expect(extractComponentDependencies({} as any)).toEqual([]);
      expect(
        extractComponentDependencies({
          id: "1",
          tag: "Card",
          attributes: {},
          styles: {},
          children: [null as any, undefined as any, "Text content"],
        })
      ).toEqual(["Card"]);
    });
  });

  // =========================================================================
  // 3. BOUNDED HISTORY STACK MEMORY LIMITS (F-PM-5)
  // =========================================================================
  describe("Bounded undoStack and redoStack Memory and History Limit Invariants", () => {
    it("strictly bounds undoStack depth to maxHistory over 200 operations", () => {
      const MAX_HISTORY = 15;
      const doc = new ProjectDocument(makeDocModel(), MAX_HISTORY);
      expect(doc.historyLimit).toBe(MAX_HISTORY);

      // Perform 200 operations
      for (let i = 0; i < 200; i++) {
        const opRes = doc.applyOperation({
          type: "set-property",
          id: `op-prop-${i}`,
          targetId: "root-1",
          key: "step",
          value: i,
          timestamp: Date.now(),
        });
        expect(opRes.success).toBe(true);
      }

      // Can undo exactly MAX_HISTORY times
      let undoCount = 0;
      while (doc.canUndo) {
        const undone = doc.undo();
        if (undone) undoCount++;
      }
      expect(undoCount).toBe(MAX_HISTORY);
      expect(doc.canUndo).toBe(false);

      // Can redo exactly MAX_HISTORY times
      let redoCount = 0;
      while (doc.canRedo) {
        const redone = doc.redo();
        if (redone) redoCount++;
      }
      expect(redoCount).toBe(MAX_HISTORY);
      expect(doc.canRedo).toBe(false);
    });

    it("verifies single-step history limit (maxHistory = 1)", () => {
      const doc = new ProjectDocument(makeDocModel(), 1);
      expect(doc.historyLimit).toBe(1);

      doc.applyOperation({
        type: "set-property",
        id: "op-1",
        targetId: "root-1",
        key: "val",
        value: "first",
        timestamp: Date.now(),
      });
      expect(doc.getNode("root-1")?.attributes.val).toBe("first");

      doc.applyOperation({
        type: "set-property",
        id: "op-2",
        targetId: "root-1",
        key: "val",
        value: "second",
        timestamp: Date.now(),
      });
      expect(doc.getNode("root-1")?.attributes.val).toBe("second");

      // Undo once -> reverts second to first
      expect(doc.canUndo).toBe(true);
      const u1 = doc.undo();
      expect(u1).toBe(true);
      expect(doc.getNode("root-1")?.attributes.val).toBe("first");

      // Cannot undo again because maxHistory was 1
      expect(doc.canUndo).toBe(false);
      expect(doc.undo()).toBe(false);

      // Redo once -> restores second
      expect(doc.canRedo).toBe(true);
      const r1 = doc.redo();
      expect(r1).toBe(true);
      expect(doc.getNode("root-1")?.attributes.val).toBe("second");
      expect(doc.canRedo).toBe(false);
    });

    it("defaults invalid maxHistory values (0, negative, NaN, null) to safe default 50", () => {
      const docZero = new ProjectDocument(makeDocModel(), 0);
      expect(docZero.historyLimit).toBe(50);

      const docNeg = new ProjectDocument(makeDocModel(), -10);
      expect(docNeg.historyLimit).toBe(50);

      const docNaN = new ProjectDocument(makeDocModel(), NaN);
      expect(docNaN.historyLimit).toBe(50);

      const docNull = new ProjectDocument(makeDocModel(), null as any);
      expect(docNull.historyLimit).toBe(50);
    });

    it("clears redoStack immediately when a new operation is applied after undo", () => {
      const doc = new ProjectDocument(makeDocModel(), 10);

      doc.applyOperation({
        type: "set-property",
        id: "op-1",
        targetId: "root-1",
        key: "a",
        value: 1,
        timestamp: Date.now(),
      });
      doc.applyOperation({
        type: "set-property",
        id: "op-2",
        targetId: "root-1",
        key: "b",
        value: 2,
        timestamp: Date.now(),
      });

      expect(doc.undo()).toBe(true); // Undo op-2
      expect(doc.canRedo).toBe(true);

      // Apply new operation
      doc.applyOperation({
        type: "set-property",
        id: "op-3",
        targetId: "root-1",
        key: "c",
        value: 3,
        timestamp: Date.now(),
      });

      // Redo stack must be emptied
      expect(doc.canRedo).toBe(false);
      expect(doc.redo()).toBe(false);

      // Undo now reverts op-3
      expect(doc.undo()).toBe(true);
      expect(doc.getNode("root-1")?.attributes.c).toBeUndefined();
    });
  });

  // =========================================================================
  // 4. COMPONENT GRAPH RENAME CASCADES & ZOMBIE SYMBOL REMOVAL (F-PM-3)
  // =========================================================================
  describe("Component Symbol Graph & Massive Rename Cascades", () => {
    it("prunes zombie component symbols during a 50-component rename cascade", () => {
      const graph = new ProjectGraph();
      const COUNT = 50;

      // 1. Initial registration of 50 components in 50 distinct files
      for (let i = 0; i < COUNT; i++) {
        const root: ElementNode = {
          id: `root-${i}`,
          tag: `Comp_${i}`,
          attributes: {},
          styles: {},
          children: [],
        };
        const res = graph.registerComponent(`src/comp_${i}.nv`, `Comp_${i}`, root);
        expect(res.success).toBe(true);
        expect(graph.hasComponent(`Comp_${i}`)).toBe(true);
      }
      expect(graph.getComponentNames().length).toBe(COUNT);

      // 2. Cascade rename all 50 components in their respective files
      for (let i = 0; i < COUNT; i++) {
        const newRoot: ElementNode = {
          id: `root-${i}`,
          tag: `Renamed_${i}`,
          attributes: {},
          styles: {},
          children: [],
        };
        const res = graph.registerComponent(`src/comp_${i}.nv`, `Renamed_${i}`, newRoot);
        expect(res.success).toBe(true);
      }

      // 3. Verify: ZERO old component names exist as zombies
      expect(graph.getComponentNames().length).toBe(COUNT);
      for (let i = 0; i < COUNT; i++) {
        expect(graph.hasComponent(`Comp_${i}`)).toBe(false);
        expect(graph.getComponent(`Comp_${i}`)).toBeUndefined();
        expect(graph.hasComponent(`Renamed_${i}`)).toBe(true);
        expect(graph.getComponent(`Renamed_${i}`)?.uri).toBe(`src/comp_${i}.nv`);
      }
    });

    it("handles multiple sequential renames within the same file without symbol leakage", () => {
      const graph = new ProjectGraph();
      const uri = "src/DynamicCard.nv";
      const names = ["CardV1", "CardV2", "CardV3", "CardFinal", "CardProduction"];

      for (const name of names) {
        const root: ElementNode = { id: "root-dyn", tag: name, attributes: {}, styles: {}, children: [] };
        const res = graph.registerComponent(uri, name, root);
        expect(res.success).toBe(true);
      }

      // Only the final name should remain
      expect(graph.getComponentNames()).toEqual(["CardProduction"]);
      for (let i = 0; i < names.length - 1; i++) {
        expect(graph.hasComponent(names[i])).toBe(false);
      }
      expect(graph.hasComponent("CardProduction")).toBe(true);

      // Unregister file should completely remove it
      graph.unregisterFile(uri);
      expect(graph.getComponentNames()).toEqual([]);
      expect(graph.hasComponent("CardProduction")).toBe(false);
    });

    it("detects dependency cycles in ProjectGraph.validateGraph and reports circular path", () => {
      const graph = new ProjectGraph();

      // Loop: ServiceA -> ServiceB -> ServiceC -> ServiceA
      const rootA: ElementNode = {
        id: "ra",
        tag: "ServiceA",
        attributes: {},
        styles: {},
        children: [{ id: "ca", tag: "ServiceB", attributes: {}, styles: {}, children: [] }],
      };
      const rootB: ElementNode = {
        id: "rb",
        tag: "ServiceB",
        attributes: {},
        styles: {},
        children: [{ id: "cb", tag: "ServiceC", attributes: {}, styles: {}, children: [] }],
      };
      const rootC: ElementNode = {
        id: "rc",
        tag: "ServiceC",
        attributes: {},
        styles: {},
        children: [{ id: "cc", tag: "ServiceA", attributes: {}, styles: {}, children: [] }],
      };

      graph.registerComponent("src/ServiceA.nv", "ServiceA", rootA);
      graph.registerComponent("src/ServiceB.nv", "ServiceB", rootB);
      graph.registerComponent("src/ServiceC.nv", "ServiceC", rootC);

      const validation = graph.validateGraph("ServiceA");
      expect(validation.valid).toBe(false);
      const cycleDiag = validation.diagnostics.find(d => d.code === DiagnosticCodes.BUILD_DEPENDENCY_ERROR);
      expect(cycleDiag).toBeDefined();
      expect(cycleDiag?.message).toMatch(/Circular dependency detected/);
      expect(cycleDiag?.message).toMatch(/ServiceA/);
    });

    it("computes accurate topological sort order on a multi-tier dependency hierarchy", () => {
      const graph = new ProjectGraph();

      // Architecture:
      // App -> Header, MainContent, Footer
      // Header -> UserBadge, NavMenu
      // NavMenu -> Icon
      // Footer -> Icon
      // MainContent -> DataGrid
      // DataGrid -> Icon
      const makeNode = (name: string, depTags: string[]): ElementNode => ({
        id: `node-${name}`,
        tag: "view",
        attributes: {},
        styles: {},
        children: depTags.map((dep, idx) => ({
          id: `child-${name}-${idx}`,
          tag: dep,
          attributes: {},
          styles: {},
          children: [],
        })),
      });

      graph.registerComponent("src/Icon.nv", "Icon", makeNode("Icon", []));
      graph.registerComponent("src/DataGrid.nv", "DataGrid", makeNode("DataGrid", ["Icon"]));
      graph.registerComponent("src/UserBadge.nv", "UserBadge", makeNode("UserBadge", []));
      graph.registerComponent("src/NavMenu.nv", "NavMenu", makeNode("NavMenu", ["Icon"]));
      graph.registerComponent("src/Header.nv", "Header", makeNode("Header", ["UserBadge", "NavMenu"]));
      graph.registerComponent("src/Footer.nv", "Footer", makeNode("Footer", ["Icon"]));
      graph.registerComponent("src/MainContent.nv", "MainContent", makeNode("MainContent", ["DataGrid"]));
      graph.registerComponent("src/App.nv", "App", makeNode("App", ["Header", "MainContent", "Footer"]));

      const validation = graph.validateGraph("App");
      expect(validation.valid).toBe(true);

      const topoOrder = graph.getTopologicalOrder();
      expect(topoOrder.length).toBe(8);

      // In topological order, a dependency must appear BEFORE its dependents
      const indexOf = (name: string) => topoOrder.indexOf(name);
      expect(indexOf("Icon")).toBeLessThan(indexOf("NavMenu"));
      expect(indexOf("Icon")).toBeLessThan(indexOf("Footer"));
      expect(indexOf("Icon")).toBeLessThan(indexOf("DataGrid"));
      expect(indexOf("NavMenu")).toBeLessThan(indexOf("Header"));
      expect(indexOf("UserBadge")).toBeLessThan(indexOf("Header"));
      expect(indexOf("DataGrid")).toBeLessThan(indexOf("MainContent"));
      expect(indexOf("Header")).toBeLessThan(indexOf("App"));
      expect(indexOf("MainContent")).toBeLessThan(indexOf("App"));
      expect(indexOf("Footer")).toBeLessThan(indexOf("App"));
    });

    it("respects cooperative CancellationToken across all ProjectGraph operations", () => {
      const cts = new CancellationTokenSource();
      cts.cancel("Operation cancelled by challenger test");

      const graph = new ProjectGraph();
      const rootNode: ElementNode = { id: "1", tag: "App", attributes: {}, styles: {}, children: [] };

      // Cancellation during registerComponent
      expect(() => graph.registerComponent("src/App.nv", "App", rootNode, 1, cts.token)).toThrow(
        CancellationError
      );

      // Now register component without cancellation so graph is populated
      graph.registerComponent("src/App.nv", "App", rootNode, 1);

      expect(() => graph.validateGraph("App", 1, cts.token)).toThrow(CancellationError);
      expect(() => graph.getTopologicalOrder(cts.token)).toThrow(CancellationError);
      expect(() => extractComponentDependencies(rootNode, cts.token)).toThrow(CancellationError);
    });
  });

  // =========================================================================
  // 5. RAPID RANDOMIZED OPERATION BURST FUZZER (500+ OPERATIONS)
  // =========================================================================
  describe("Randomized Operation Fuzzer & Structural Integrity", () => {
    it("executes 600 rapid randomized operations with undo/redo and maintains tree integrity", () => {
      const doc = new ProjectDocument(makeDocModel("view", "root-0"), 50);
      const insertedIds: string[] = ["root-0"];
      let opCounter = 0;

      // Deterministic pseudorandom generator (LCG)
      let seed = 42;
      const nextRand = () => {
        seed = (seed * 1664525 + 1013904223) % 4294967296;
        return seed / 4294967296;
      };

      const TOTAL_OPS = 600;

      for (let i = 0; i < TOTAL_OPS; i++) {
        const choice = Math.floor(nextRand() * 6);

        switch (choice) {
          case 0: {
            // insert-node
            const parentId = insertedIds[Math.floor(nextRand() * insertedIds.length)];
            const parentNode = doc.getNode(parentId);
            if (parentNode) {
              const newId = `node-${++opCounter}`;
              const insertIdx = Math.floor(nextRand() * (parentNode.children.length + 1));
              const res = doc.applyOperation({
                type: "insert-node",
                id: `op-ins-${opCounter}`,
                targetId: parentId,
                index: insertIdx,
                node: {
                  id: newId,
                  tag: "box",
                  attributes: { propKey: `val-${opCounter}` },
                  styles: { padding: `${opCounter}px` },
                  children: [],
                },
                timestamp: Date.now(),
              });
              if (res.success) {
                insertedIds.push(newId);
              }
            }
            break;
          }
          case 1: {
            // set-property
            const targetId = insertedIds[Math.floor(nextRand() * insertedIds.length)];
            doc.applyOperation({
              type: "set-property",
              id: `op-prop-${++opCounter}`,
              targetId,
              key: `attr_${opCounter % 5}`,
              value: `data-${opCounter}`,
              timestamp: Date.now(),
            });
            break;
          }
          case 2: {
            // set-style
            const targetId = insertedIds[Math.floor(nextRand() * insertedIds.length)];
            doc.applyOperation({
              type: "set-style",
              id: `op-style-${++opCounter}`,
              targetId,
              property: "margin",
              value: `${opCounter % 20}px`,
              timestamp: Date.now(),
            });
            break;
          }
          case 3: {
            // remove-node (non-root only)
            if (insertedIds.length > 3) {
              const nonRootIdx = 1 + Math.floor(nextRand() * (insertedIds.length - 1));
              const targetId = insertedIds[nonRootIdx];
              const res = doc.applyOperation({
                type: "remove-node",
                id: `op-rem-${++opCounter}`,
                targetId,
                timestamp: Date.now(),
              });
              if (res.success) {
                insertedIds.splice(nonRootIdx, 1);
              }
            }
            break;
          }
          case 4: {
            // undo
            if (doc.canUndo) {
              doc.undo();
            }
            break;
          }
          case 5: {
            // redo
            if (doc.canRedo) {
              doc.redo();
            }
            break;
          }
        }

        // Periodic invariant verification every 50 operations
        if (i % 50 === 0) {
          const jsonTree = doc.toJSON();
          expect(jsonTree).toBeDefined();
          expect(jsonTree.id).toBe("root-0");

          // Verify every reachable node has consistent parentId and exists in index
          const verifySubtree = (node: ElementNode, expectedParentId?: string) => {
            expect(node.id).toBeDefined();
            const indexed = doc.getNode(node.id);
            expect(indexed).toBeDefined();
            expect(indexed?.id).toBe(node.id);
            if (expectedParentId) {
              expect(indexed?.parentId).toBe(expectedParentId);
            }
            for (const child of node.children || []) {
              if (typeof child !== "string" && child) {
                verifySubtree(child, node.id);
              }
            }
          };
          verifySubtree(jsonTree);
        }
      }

      // Final post-burst health check
      expect(doc.version).toBeGreaterThan(1);
      const finalJson = doc.toJSON();
      expect(finalJson.id).toBe("root-0");
      expect(Array.isArray(finalJson.children)).toBe(true);
    });
  });

  // =========================================================================
  // 6. ADVERSARIAL MANIFEST VALIDATION (BOUNDARY CASES)
  // =========================================================================
  describe("Adversarial Manifest Validation Boundary Cases", () => {
    it("rejects non-object manifests (primitive types, arrays, null)", () => {
      expect(validateProjectManifest(null).valid).toBe(false);
      expect(validateProjectManifest(undefined).valid).toBe(false);
      expect(validateProjectManifest("string").valid).toBe(false);
      expect(validateProjectManifest(12345).valid).toBe(false);
      expect(validateProjectManifest([]).valid).toBe(false);
    });

    it("rejects entry path traversals escaping project root", () => {
      const maliciousEntries = [
        "../secret.nv",
        "../../etc/passwd.nv",
        "/etc/passwd.nv",
        "\\Windows\\System32.nv",
        "C:\\Sensitive\\File.nv",
        "d:/Data.nv",
      ];

      for (const entry of maliciousEntries) {
        const res = validateProjectManifest({
          name: "TestApp",
          version: "1.0.0",
          schemaVersion: 1,
          entry,
        });
        expect(res.valid).toBe(false);
        const traversalDiag = res.diagnostics.find(
          d =>
            d.code === DiagnosticCodes.PROJ_INVALID_CONFIG &&
            (d.title?.includes("escapes project root") || d.message?.includes("cannot be absolute or traverse"))
        );
        expect(traversalDiag).toBeDefined();
      }
    });

    it("accepts valid manifest and emits warnings on unrecognized fields", () => {
      const res = validateProjectManifest({
        name: "ValidApp",
        version: "2.1.0",
        schemaVersion: 1,
        entry: "src/main.nv",
        settings: {
          theme: "dark",
          targetBrowsers: ["Chrome > 90"],
          mediaOptimization: true,
          unrecognizedSetting: "experimental",
        },
        extraTopLevelProp: 42,
      });

      expect(res.valid).toBe(true);
      expect(res.manifest?.name).toBe("ValidApp");
      const warnings = res.diagnostics.filter(d => d.severity === "warning");
      expect(warnings.length).toBe(2); // One for unrecognizedSetting, one for extraTopLevelProp
    });
  });
});
