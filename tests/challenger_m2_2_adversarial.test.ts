/**
 * Challenger 2 Adversarial Stress Test Suite for Milestone 2 (@nova/project-model)
 *
 * This empirical challenge suite probes:
 * - High-concurrency document operations and tree-index invariant preservation
 * - Bounded undo/redo memory, FIFO eviction, and deep reversible history
 * - Adversarial move-node topologies (self, descendants, boundaries)
 * - Cyclic subtree insertion rejection and diamond DAG handling
 * - Component dependency cycles and topological sort under cooperative cancellation
 * - Component rename symbol synchronization and file unregistration
 * - Heterogeneous children, string literals, and extreme tree dimensions
 */

import { describe, it, expect } from "vitest";
import {
  CancellationTokenSource,
  CancellationError,
} from "@nova/core";
import { DiagnosticCodes } from "@nova/diagnostics";
import {
  ProjectDocument,
  DocumentModel,
  ElementNode,
  ProjectGraph,
  extractComponentDependencies,
  validateProjectManifest,
  DocumentOperation,
} from "@nova/project-model";

// Oracle Helper: Check full consistency between tree hierarchy and document index
function assertDocumentInvariants(doc: ProjectDocument): void {
  const indexedIds = new Set<string>();
  const visitedNodes = new Set<ElementNode>();

  function walk(node: ElementNode, expectedParentId?: string) {
    expect(node).toBeDefined();
    expect(node.id).toBeTypeOf("string");
    expect(node.id.length).toBeGreaterThan(0);
    expect(visitedNodes.has(node)).toBe(false); // No cycles
    visitedNodes.add(node);

    expect(node.parentId).toBe(expectedParentId);
    expect(Array.isArray(node.children)).toBe(true);
    expect(typeof node.attributes).toBe("object");
    expect(typeof node.styles).toBe("object");

    // Indexed lookup must return a matching clone
    const indexed = doc.getNode(node.id);
    expect(indexed).toBeDefined();
    expect(indexed!.id).toBe(node.id);
    expect(indexed!.tag).toBe(node.tag);
    expect(indexed!.parentId).toBe(expectedParentId);

    indexedIds.add(node.id);

    for (const child of node.children) {
      if (typeof child !== "string" && child) {
        walk(child, node.id);
      }
    }
  }

  walk(doc.root);

  // Verify getNode returns undefined for non-existent IDs
  expect(doc.getNode("__non__existent__id__")).toBeUndefined();
}

describe("Challenger 2 — Adversarial Stress Suite (@nova/project-model)", () => {
  // =========================================================================
  // 1. HIGH-CONCURRENCY RANDOMIZED OPERATION FUZZER & TREE INVARIANTS
  // =========================================================================
  describe("Challenge 1: High-Concurrency Operations & Tree-Index Invariants", () => {
    it("preserves strict index-tree invariants across 200 random mixed operations", () => {
      const doc = new ProjectDocument({
        uri: "fuzz.nv",
        version: 1,
        root: {
          id: "root",
          tag: "view",
          attributes: { title: "FuzzRoot" },
          styles: {},
          children: [
            { id: "c1", tag: "view", attributes: {}, styles: {}, children: [] },
            { id: "c2", tag: "view", attributes: {}, styles: {}, children: [] },
          ],
        },
      }, 100);

      assertDocumentInvariants(doc);

      let nodeCounter = 3;
      const opLog: DocumentOperation[] = [];

      for (let i = 0; i < 200; i++) {
        // Collect current live IDs
        const liveIds: string[] = [];
        const collect = (n: ElementNode) => {
          liveIds.push(n.id);
          for (const c of n.children) {
            if (typeof c !== "string" && c) collect(c);
          }
        };
        collect(doc.root);

        const opChoice = Math.floor(Math.random() * 5);
        const randomTargetId = liveIds[Math.floor(Math.random() * liveIds.length)];

        switch (opChoice) {
          case 0: {
            // set-property
            const res = doc.applyOperation({
              id: `op-prop-${i}`,
              type: "set-property",
              targetId: randomTargetId,
              key: `attr_${i % 10}`,
              value: `val_${i}`,
              timestamp: Date.now(),
            });
            expect(res.success).toBe(true);
            break;
          }
          case 1: {
            // set-style
            const res = doc.applyOperation({
              id: `op-style-${i}`,
              type: "set-style",
              targetId: randomTargetId,
              property: `style_${i % 5}`,
              value: i * 2,
              timestamp: Date.now(),
            });
            expect(res.success).toBe(true);
            break;
          }
          case 2: {
            // insert-node
            const targetNode = doc.getNode(randomTargetId)!;
            const insertIndex = Math.floor(Math.random() * ((targetNode.children?.length ?? 0) + 1));
            const newId = `node_${nodeCounter++}`;
            const res = doc.applyOperation({
              id: `op-insert-${i}`,
              type: "insert-node",
              targetId: randomTargetId,
              index: insertIndex,
              node: {
                id: newId,
                tag: i % 2 === 0 ? "text" : "view",
                attributes: { createdIn: i },
                styles: {},
                children: [],
              },
              timestamp: Date.now(),
            });
            expect(res.success).toBe(true);
            break;
          }
          case 3: {
            // move-node (avoid moving root)
            if (randomTargetId !== "root" && liveIds.length > 2) {
              const potentialParents = liveIds.filter((id) => id !== randomTargetId);
              const newParentId = potentialParents[Math.floor(Math.random() * potentialParents.length)];
              const newParent = doc.getNode(newParentId);
              if (newParent) {
                const moveIdx = Math.floor(Math.random() * ((newParent.children?.length ?? 0) + 1));
                const res = doc.applyOperation({
                  id: `op-move-${i}`,
                  type: "move-node",
                  targetId: randomTargetId,
                  newParentId,
                  newIndex: moveIdx,
                  timestamp: Date.now(),
                });
                // May succeed or fail if descendant cycle; if fail, must reject gracefully
                if (!res.success) {
                  expect(res.diagnosticCode).toBe(DiagnosticCodes.LANG_INVALID_NESTING);
                }
              }
            }
            break;
          }
          case 4: {
            // remove-node (never remove root)
            if (randomTargetId !== "root") {
              const res = doc.applyOperation({
                id: `op-remove-${i}`,
                type: "remove-node",
                targetId: randomTargetId,
                timestamp: Date.now(),
              });
              expect(res.success).toBe(true);
              expect(doc.getNode(randomTargetId)).toBeUndefined();
            }
            break;
          }
        }

        // Periodic invariant assertion
        if (i % 20 === 0) {
          assertDocumentInvariants(doc);
        }
      }

      assertDocumentInvariants(doc);
    });

    it("verifies rapid alternating burst of 50 undos and 50 redos restores identical AST", () => {
      const doc = new ProjectDocument({
        uri: "burst.nv",
        version: 1,
        root: { id: "root", tag: "view", attributes: { step: 0 }, styles: {}, children: [] },
      }, 100);

      for (let i = 1; i <= 30; i++) {
        doc.applyOperation({
          id: `burst-prop-${i}`,
          type: "set-property",
          targetId: "root",
          key: "step",
          value: i,
          timestamp: Date.now(),
        });
        doc.applyOperation({
          id: `burst-insert-${i}`,
          type: "insert-node",
          targetId: "root",
          index: 0,
          node: { id: `child-${i}`, tag: "text", attributes: { val: i }, styles: {}, children: [] },
          timestamp: Date.now(),
        });
      }

      const stateAt60Ops = JSON.stringify(doc.toJSON());
      expect(doc.root.children.length).toBe(30);

      // Undo 30 steps
      for (let u = 0; u < 30; u++) {
        expect(doc.undo()).toBe(true);
      }
      expect(doc.root.children.length).toBe(15);
      assertDocumentInvariants(doc);

      // Redo 30 steps
      for (let r = 0; r < 30; r++) {
        expect(doc.redo()).toBe(true);
      }
      expect(doc.root.children.length).toBe(30);
      expect(JSON.stringify(doc.toJSON())).toBe(stateAt60Ops);
      assertDocumentInvariants(doc);
    });
  });

  // =========================================================================
  // 2. BOUNDED UNDOSTACK MEMORY & CAPACITY FALLBACKS
  // =========================================================================
  describe("Challenge 2: Memory Bounds, FIFO History Truncation & Parameter Rigor", () => {
    it("strictly bounds history memory under 500 consecutive operations", () => {
      const capacity = 10;
      const doc = new ProjectDocument({
        uri: "bound.nv",
        version: 1,
        root: { id: "root", tag: "view", attributes: { count: 0 }, styles: {}, children: [] },
      }, capacity);

      expect(doc.historyLimit).toBe(capacity);

      // Apply 500 operations
      for (let i = 1; i <= 500; i++) {
        doc.applyOperation({
          id: `op-${i}`,
          type: "set-property",
          targetId: "root",
          key: "count",
          value: i,
          timestamp: Date.now(),
        });
      }

      // Can undo exactly `capacity` times
      let undoCount = 0;
      while (doc.canUndo) {
        const ok = doc.undo();
        if (ok) undoCount++;
        else break;
      }

      expect(undoCount).toBe(capacity);
      expect(doc.canUndo).toBe(false);
      // The oldest state reachable is 500 - 10 = 490
      expect(doc.root.attributes.count).toBe(490);

      // Can redo exactly `capacity` times
      let redoCount = 0;
      while (doc.canRedo) {
        const ok = doc.redo();
        if (ok) redoCount++;
        else break;
      }

      expect(redoCount).toBe(capacity);
      expect(doc.canRedo).toBe(false);
      expect(doc.root.attributes.count).toBe(500);
    });

    it.each([
      { input: 0, expected: 50 },
      { input: -10, expected: 50 },
      { input: NaN, expected: 50 },
      { input: undefined as any, expected: 50 },
      { input: null as any, expected: 50 },
      { input: "100" as any, expected: 50 },
      { input: 1, expected: 1 },
      { input: 5, expected: 5 },
      { input: 100, expected: 100 },
    ])("correctly validates maxHistory parameter: $input -> $expected", ({ input, expected }) => {
      const doc = new ProjectDocument({
        uri: "param.nv",
        version: 1,
        root: { id: "root", tag: "view", attributes: {}, styles: {}, children: [] },
      }, input);

      expect(doc.historyLimit).toBe(expected);
    });

    it("verifies single-step capacity (maxHistory = 1) works without corruption", () => {
      const doc = new ProjectDocument({
        uri: "single.nv",
        version: 1,
        root: { id: "root", tag: "view", attributes: { v: 0 }, styles: {}, children: [] },
      }, 1);

      doc.applyOperation({
        id: "op-1",
        type: "set-property",
        targetId: "root",
        key: "v",
        value: 1,
        timestamp: Date.now(),
      });
      doc.applyOperation({
        id: "op-2",
        type: "set-property",
        targetId: "root",
        key: "v",
        value: 2,
        timestamp: Date.now(),
      });

      expect(doc.canUndo).toBe(true);
      expect(doc.undo()).toBe(true);
      expect(doc.root.attributes.v).toBe(1); // op-1 is oldest remembered
      expect(doc.canUndo).toBe(false); // only 1 step retained!

      expect(doc.canRedo).toBe(true);
      expect(doc.redo()).toBe(true);
      expect(doc.root.attributes.v).toBe(2);
      expect(doc.canRedo).toBe(false);
    });
  });

  // =========================================================================
  // 3. ADVERSARIAL MOVE-NODE TOPOLOGIES & CYCLE PREVENTION
  // =========================================================================
  describe("Challenge 3: Move-Node Topological Rigor & Boundary Violations", () => {
    it("rejects moving root node", () => {
      const doc = new ProjectDocument({
        uri: "root-move.nv",
        version: 1,
        root: {
          id: "root",
          tag: "view",
          attributes: {},
          styles: {},
          children: [{ id: "c1", tag: "view", attributes: {}, styles: {}, children: [] }],
        },
      });

      const res = doc.applyOperation({
        id: "op-move-root",
        type: "move-node",
        targetId: "root",
        newParentId: "c1",
        newIndex: 0,
        timestamp: Date.now(),
      });

      expect(res.success).toBe(false);
      expect(res.error).toContain("Cannot move");
    });

    it("rejects moving a node into itself", () => {
      const doc = new ProjectDocument({
        uri: "self-move.nv",
        version: 1,
        root: {
          id: "root",
          tag: "view",
          attributes: {},
          styles: {},
          children: [{ id: "c1", tag: "view", attributes: {}, styles: {}, children: [] }],
        },
      });

      const res = doc.applyOperation({
        id: "op-move-self",
        type: "move-node",
        targetId: "c1",
        newParentId: "c1",
        newIndex: 0,
        timestamp: Date.now(),
      });

      expect(res.success).toBe(false);
      expect(res.error).toMatch(/Cannot move node 'c1' into itself/);
    });

    it("rejects moving an ancestor into a deep 5-level descendant", () => {
      // root -> level1 -> level2 -> level3 -> level4 -> level5
      const doc = new ProjectDocument({
        uri: "deep-move.nv",
        version: 1,
        root: {
          id: "root",
          tag: "view",
          attributes: {},
          styles: {},
          children: [
            {
              id: "lvl1",
              tag: "view",
              attributes: {},
              styles: {},
              children: [
                {
                  id: "lvl2",
                  tag: "view",
                  attributes: {},
                  styles: {},
                  children: [
                    {
                      id: "lvl3",
                      tag: "view",
                      attributes: {},
                      styles: {},
                      children: [
                        {
                          id: "lvl4",
                          tag: "view",
                          attributes: {},
                          styles: {},
                          children: [
                            {
                              id: "lvl5",
                              tag: "view",
                              attributes: {},
                              styles: {},
                              children: [],
                            },
                          ],
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        },
      });

      // Attempt to move lvl1 into lvl5
      const res = doc.applyOperation({
        id: "op-move-ancestor",
        type: "move-node",
        targetId: "lvl1",
        newParentId: "lvl5",
        newIndex: 0,
        timestamp: Date.now(),
      });

      expect(res.success).toBe(false);
      expect(res.error).toMatch(/Cannot move node 'lvl1' into itself or its descendant/);
      expect(doc.version).toBe(1); // untouched
    });

    it("rejects invalid destination indices for move-node", () => {
      const doc = new ProjectDocument({
        uri: "move-idx.nv",
        version: 1,
        root: {
          id: "root",
          tag: "view",
          attributes: {},
          styles: {},
          children: [
            { id: "a", tag: "view", attributes: {}, styles: {}, children: [] },
            { id: "b", tag: "view", attributes: {}, styles: {}, children: [] },
          ],
        },
      });

      // Negative index
      const resNeg = doc.applyOperation({
        id: "op-move-neg",
        type: "move-node",
        targetId: "a",
        newParentId: "root",
        newIndex: -1,
        timestamp: Date.now(),
      });
      expect(resNeg.success).toBe(false);

      // Out of bounds index (> children.length - 1 when same parent)
      const resOob = doc.applyOperation({
        id: "op-move-oob",
        type: "move-node",
        targetId: "a",
        newParentId: "root",
        newIndex: 10,
        timestamp: Date.now(),
      });
      expect(resOob.success).toBe(false);
    });

    it("reorders siblings cleanly within same parent and reverses with undo/redo", () => {
      const doc = new ProjectDocument({
        uri: "reorder.nv",
        version: 1,
        root: {
          id: "root",
          tag: "view",
          attributes: {},
          styles: {},
          children: [
            { id: "x", tag: "text", attributes: { c: "X" }, styles: {}, children: [] },
            { id: "y", tag: "text", attributes: { c: "Y" }, styles: {}, children: [] },
            { id: "z", tag: "text", attributes: { c: "Z" }, styles: {}, children: [] },
          ],
        },
      });

      // Move 'x' to index 2 (end of array after removal of x)
      const moveRes = doc.applyOperation({
        id: "op-move-end",
        type: "move-node",
        targetId: "x",
        newParentId: "root",
        newIndex: 2,
        timestamp: Date.now(),
      });
      expect(moveRes.success).toBe(true);
      const childIdsAfterMove = doc.root.children.map((c: any) => c.id);
      expect(childIdsAfterMove).toEqual(["y", "z", "x"]);

      // Undo
      expect(doc.undo()).toBe(true);
      const childIdsAfterUndo = doc.root.children.map((c: any) => c.id);
      expect(childIdsAfterUndo).toEqual(["x", "y", "z"]);

      // Redo
      expect(doc.redo()).toBe(true);
      const childIdsAfterRedo = doc.root.children.map((c: any) => c.id);
      expect(childIdsAfterRedo).toEqual(["y", "z", "x"]);
    });
  });

  // =========================================================================
  // 4. SUBTREE CYCLES, MULTI-CYCLE ATTACKS & EXTRACT DEPENDENCIES
  // =========================================================================
  describe("Challenge 4: Cyclic Subtree Rejection & Dependency Extraction", () => {
    it("rejects multi-node indirect cycle (A -> B -> C -> A) during insert-node", () => {
      const doc = new ProjectDocument({
        uri: "indirect-cycle.nv",
        version: 1,
        root: { id: "root", tag: "view", attributes: {}, styles: {}, children: [] },
      });

      const nodeA: ElementNode = { id: "nodeA", tag: "view", attributes: {}, styles: {}, children: [] };
      const nodeB: ElementNode = { id: "nodeB", tag: "view", attributes: {}, styles: {}, children: [] };
      const nodeC: ElementNode = { id: "nodeC", tag: "view", attributes: {}, styles: {}, children: [] };

      nodeA.children.push(nodeB);
      nodeB.children.push(nodeC);
      nodeC.children.push(nodeA); // Back to A

      const res = doc.applyOperation({
        id: "op-insert-cyclic",
        type: "insert-node",
        targetId: "root",
        index: 0,
        node: nodeA,
        timestamp: Date.now(),
      });

      expect(res.success).toBe(false);
      expect(res.error).toMatch(/Cycle detected in element subtree/);
      expect(res.diagnosticCode).toBe(DiagnosticCodes.LANG_INVALID_NESTING);
      expect(doc.root.children.length).toBe(0);
    });

    it("rejects deep self-loop in child node during insert-node", () => {
      const doc = new ProjectDocument({
        uri: "deep-loop.nv",
        version: 1,
        root: { id: "root", tag: "view", attributes: {}, styles: {}, children: [] },
      });

      const parent: ElementNode = { id: "p", tag: "view", attributes: {}, styles: {}, children: [] };
      const child: ElementNode = { id: "c", tag: "view", attributes: {}, styles: {}, children: [] };
      child.children.push(child); // Self loop
      parent.children.push(child);

      const res = doc.applyOperation({
        id: "op-insert-deep-loop",
        type: "insert-node",
        targetId: "root",
        index: 0,
        node: parent,
        timestamp: Date.now(),
      });

      expect(res.success).toBe(false);
      expect(res.error).toMatch(/Cycle detected/);
      expect(doc.root.children.length).toBe(0);
    });

    it("rejects duplicate node IDs within the inserted subtree itself", () => {
      const doc = new ProjectDocument({
        uri: "dup-subtree.nv",
        version: 1,
        root: { id: "root", tag: "view", attributes: {}, styles: {}, children: [] },
      });

      const parent: ElementNode = {
        id: "parent-node",
        tag: "view",
        attributes: {},
        styles: {},
        children: [
          { id: "duplicate-id", tag: "text", attributes: {}, styles: {}, children: [] },
          { id: "duplicate-id", tag: "button", attributes: {}, styles: {}, children: [] },
        ],
      };

      const res = doc.applyOperation({
        id: "op-insert-dup",
        type: "insert-node",
        targetId: "root",
        index: 0,
        node: parent,
        timestamp: Date.now(),
      });

      expect(res.success).toBe(false);
      expect(res.error).toContain("Duplicate node ID found within the incoming subtree itself");
      expect(res.diagnosticCode).toBe(DiagnosticCodes.PROJ_DUPLICATE_IDENTITY);
    });

    it("extractComponentDependencies extracts all capitalized component tags and avoids cycles", () => {
      const n1: ElementNode = { id: "1", tag: "Header", attributes: {}, styles: {}, children: [] };
      const n2: ElementNode = { id: "2", tag: "view", attributes: {}, styles: {}, children: [] };
      const n3: ElementNode = { id: "3", tag: "UserProfile", attributes: {}, styles: {}, children: [] };
      const n4: ElementNode = { id: "4", tag: "button", attributes: {}, styles: {}, children: [] };
      const n5: ElementNode = { id: "5", tag: "Header", attributes: {}, styles: {}, children: [] }; // duplicate tag

      n1.children.push(n2);
      n2.children.push(n3);
      n3.children.push(n4);
      n4.children.push(n5);
      n5.children.push(n1); // Cycle

      const deps = extractComponentDependencies(n1);
      expect(deps).toEqual(expect.arrayContaining(["Header", "UserProfile"]));
      expect(deps.length).toBe(2); // Set deduplication
    });
  });

  // =========================================================================
  // 5. GRAPH CYCLES, DIAMOND DAGS, TOPOLOGICAL ORDER & CANCELLATION
  // =========================================================================
  describe("Challenge 5: Graph Topologies, Diamond DAGs, Cycles & Cancellation", () => {
    it("handles complex diamond DAG without cycle false-positives", () => {
      // Diamond DAG:
      //         App
      //       /     \
      //    Header   Sidebar
      //       \     /
      //        Logo
      const graph = new ProjectGraph();
      const makeNode = (tag: string, deps: string[]): ElementNode => ({
        id: `node-${tag}`,
        tag: "view",
        attributes: {},
        styles: {},
        children: deps.map((d) => ({
          id: `call-${tag}-${d}`,
          tag: d,
          attributes: {},
          styles: {},
          children: [],
        })),
      });

      graph.registerComponent("src/Logo.nv", "Logo", makeNode("Logo", []));
      graph.registerComponent("src/Header.nv", "Header", makeNode("Header", ["Logo"]));
      graph.registerComponent("src/Sidebar.nv", "Sidebar", makeNode("Sidebar", ["Logo"]));
      graph.registerComponent("src/App.nv", "App", makeNode("App", ["Header", "Sidebar"]));

      const validation = graph.validateGraph("App");
      expect(validation.valid).toBe(true);
      expect(validation.diagnostics.length).toBe(0);

      const order = graph.getTopologicalOrder();
      expect(order.indexOf("Logo")).toBeLessThan(order.indexOf("Header"));
      expect(order.indexOf("Logo")).toBeLessThan(order.indexOf("Sidebar"));
      expect(order.indexOf("Header")).toBeLessThan(order.indexOf("App"));
      expect(order.indexOf("Sidebar")).toBeLessThan(order.indexOf("App"));
    });

    it("detects self-cycle (A -> A) in ProjectGraph", () => {
      const graph = new ProjectGraph();
      const selfNode: ElementNode = {
        id: "self-node",
        tag: "view",
        attributes: {},
        styles: {},
        children: [{ id: "c1", tag: "SelfLoop", attributes: {}, styles: {}, children: [] }],
      };

      graph.registerComponent("src/SelfLoop.nv", "SelfLoop", selfNode);

      const val = graph.validateGraph("SelfLoop");
      expect(val.valid).toBe(false);
      expect(val.diagnostics.some((d) => d.message.includes("Circular dependency detected"))).toBe(true);
    });

    it("detects 3-node cycle (X -> Y -> Z -> X) in ProjectGraph", () => {
      const graph = new ProjectGraph();
      const nodeX: ElementNode = {
        id: "x",
        tag: "view",
        attributes: {},
        styles: {},
        children: [{ id: "cx", tag: "CompY", attributes: {}, styles: {}, children: [] }],
      };
      const nodeY: ElementNode = {
        id: "y",
        tag: "view",
        attributes: {},
        styles: {},
        children: [{ id: "cy", tag: "CompZ", attributes: {}, styles: {}, children: [] }],
      };
      const nodeZ: ElementNode = {
        id: "z",
        tag: "view",
        attributes: {},
        styles: {},
        children: [{ id: "cz", tag: "CompX", attributes: {}, styles: {}, children: [] }],
      };

      graph.registerComponent("src/CompX.nv", "CompX", nodeX);
      graph.registerComponent("src/CompY.nv", "CompY", nodeY);
      graph.registerComponent("src/CompZ.nv", "CompZ", nodeZ);

      const val = graph.validateGraph();
      expect(val.valid).toBe(false);
      const cycleDiag = val.diagnostics.find((d) => d.code === DiagnosticCodes.BUILD_DEPENDENCY_ERROR && d.message.includes("Circular dependency"));
      expect(cycleDiag).toBeDefined();
    });

    it("aborts validateGraph and getTopologicalOrder under CancellationToken", () => {
      const graph = new ProjectGraph();
      const nodeA: ElementNode = { id: "a", tag: "view", attributes: {}, styles: {}, children: [] };
      graph.registerComponent("src/A.nv", "A", nodeA);

      const cts = new CancellationTokenSource();
      cts.cancel("Challenger test cancellation");

      expect(() => graph.validateGraph("A", 1, cts.token)).toThrow(CancellationError);
      expect(() => graph.getTopologicalOrder(cts.token)).toThrow(CancellationError);
      expect(() => extractComponentDependencies(nodeA, cts.token)).toThrow(CancellationError);
      expect(() => graph.registerComponent("src/B.nv", "B", nodeA, 1, cts.token)).toThrow(CancellationError);
    });

    it("verifies getDependents and getDependencies query contracts", () => {
      const graph = new ProjectGraph();
      const nodeA: ElementNode = {
        id: "a",
        tag: "view",
        attributes: {},
        styles: {},
        children: [{ id: "b-ref", tag: "Widget", attributes: {}, styles: {}, children: [] }],
      };
      const nodeB: ElementNode = { id: "b", tag: "view", attributes: {}, styles: {}, children: [] };

      graph.registerComponent("src/Widget.nv", "Widget", nodeB);
      graph.registerComponent("src/Page.nv", "Page", nodeA);

      expect(graph.getDependencies("Page")).toEqual(["Widget"]);
      expect(graph.getDependencies("Widget")).toEqual([]);
      expect(graph.getDependents("Widget")).toEqual(["Page"]);
      expect(graph.getDependents("Page")).toEqual([]);
      expect(graph.getDependencies("NonExistent")).toEqual([]);
      expect(graph.getDependents("NonExistent")).toEqual([]);
    });
  });

  // =========================================================================
  // 6. DYNAMIC COMPONENT RENAMING & FILE SYNCHRONIZATION
  // =========================================================================
  describe("Challenge 6: Symbol Rename Dynamics & File Synchronization", () => {
    it("handles multiple consecutive renames within the same file without leaving phantom symbols", () => {
      const graph = new ProjectGraph();
      const dummyNode: ElementNode = { id: "root", tag: "view", attributes: {}, styles: {}, children: [] };

      // Step 1: Register as "Button"
      graph.registerComponent("src/Button.nv", "Button", dummyNode);
      expect(graph.hasComponent("Button")).toBe(true);
      expect(graph.getComponentNames()).toEqual(["Button"]);

      // Step 2: Rename to "PrimaryButton"
      graph.registerComponent("src/Button.nv", "PrimaryButton", dummyNode);
      expect(graph.hasComponent("PrimaryButton")).toBe(true);
      expect(graph.hasComponent("Button")).toBe(false);
      expect(graph.getComponentNames()).toEqual(["PrimaryButton"]);

      // Step 3: Rename to "ActionButton"
      graph.registerComponent("src/Button.nv", "ActionButton", dummyNode);
      expect(graph.hasComponent("ActionButton")).toBe(true);
      expect(graph.hasComponent("PrimaryButton")).toBe(false);
      expect(graph.hasComponent("Button")).toBe(false);
      expect(graph.getComponentNames()).toEqual(["ActionButton"]);

      // Step 4: Unregister file
      graph.unregisterFile("src/Button.nv");
      expect(graph.hasComponent("ActionButton")).toBe(false);
      expect(graph.getComponentNames()).toEqual([]);
    });

    it("rejects duplicate component names across different files with diagnostic error", () => {
      const graph = new ProjectGraph();
      const dummyNode: ElementNode = { id: "root", tag: "view", attributes: {}, styles: {}, children: [] };

      const res1 = graph.registerComponent("src/Header.nv", "Header", dummyNode);
      expect(res1.success).toBe(true);

      const res2 = graph.registerComponent("src/components/Header.nv", "Header", dummyNode);
      expect(res2.success).toBe(false);
      expect(res2.diagnostics.length).toBeGreaterThan(0);
      expect(res2.diagnostics[0].code).toBe(DiagnosticCodes.PROJ_DUPLICATE_IDENTITY);
    });

    it("clears all symbols and caches on graph.clear()", () => {
      const graph = new ProjectGraph();
      const dummyNode: ElementNode = { id: "root", tag: "view", attributes: {}, styles: {}, children: [] };
      graph.registerComponent("src/A.nv", "A", dummyNode);
      graph.registerComponent("src/B.nv", "B", dummyNode);
      expect(graph.getComponentNames().length).toBe(2);

      graph.clear();
      expect(graph.getComponentNames().length).toBe(0);
      expect(graph.hasComponent("A")).toBe(false);
      expect(graph.hasComponent("B")).toBe(false);
    });
  });

  // =========================================================================
  // 7. HETEROGENEOUS CHILDREN ARRAYS, STRINGS, AND EXTREME TREE DIMENSIONS
  // =========================================================================
  describe("Challenge 7: Heterogeneous Children Arrays & Extreme Tree Shapes", () => {
    it("safely traverses mixed string and ElementNode children during all operations", () => {
      const doc = new ProjectDocument({
        uri: "mixed.nv",
        version: 1,
        root: {
          id: "root-mixed",
          tag: "view",
          attributes: {},
          styles: {},
          children: [
            "Raw text snippet 1",
            { id: "child-node-1", tag: "text", attributes: { content: "Node 1" }, styles: {}, children: [] },
            "Raw text snippet 2",
            { id: "child-node-2", tag: "button", attributes: {}, styles: {}, children: [] },
            "Raw text snippet 3",
          ],
        },
      });

      expect(doc.root.children.length).toBe(5);
      expect(doc.getNode("child-node-1")).toBeDefined();
      expect(doc.getNode("child-node-2")).toBeDefined();

      // Insert between strings
      const insertRes = doc.applyOperation({
        id: "op-insert-mid",
        type: "insert-node",
        targetId: "root-mixed",
        index: 2,
        node: { id: "child-mid", tag: "view", attributes: {}, styles: {}, children: [] },
        timestamp: Date.now(),
      });
      expect(insertRes.success).toBe(true);
      expect(doc.root.children.length).toBe(6);

      // Undo
      expect(doc.undo()).toBe(true);
      expect(doc.root.children.length).toBe(5);
      expect(doc.getNode("child-mid")).toBeUndefined();
    });

    it("survives deeply nested linear tree of 80 levels without stack overflow", () => {
      let current: ElementNode = {
        id: "node-80",
        tag: "text",
        attributes: { depth: 80 },
        styles: {},
        children: [],
      };

      for (let i = 79; i >= 1; i--) {
        current = {
          id: `node-${i}`,
          tag: "view",
          attributes: { depth: i },
          styles: {},
          children: [current],
        };
      }

      const doc = new ProjectDocument({
        uri: "deep.nv",
        version: 1,
        root: current,
      });

      expect(doc.getNode("node-80")).toBeDefined();
      expect(doc.getNode("node-1")).toBeDefined();

      // Property update at deep level
      const res = doc.applyOperation({
        id: "deep-prop",
        type: "set-property",
        targetId: "node-80",
        key: "updated",
        value: true,
        timestamp: Date.now(),
      });
      expect(res.success).toBe(true);
      expect(doc.getNode("node-80")?.attributes.updated).toBe(true);

      // Undo
      expect(doc.undo()).toBe(true);
      expect(doc.getNode("node-80")?.attributes.updated).toBeUndefined();
    });

    it("survives wide tree of 500 sibling children and supports removal and undo", () => {
      const children: ElementNode[] = [];
      for (let i = 1; i <= 500; i++) {
        children.push({
          id: `wide-child-${i}`,
          tag: "text",
          attributes: { index: i },
          styles: {},
          children: [],
        });
      }

      const doc = new ProjectDocument({
        uri: "wide.nv",
        version: 1,
        root: {
          id: "wide-root",
          tag: "view",
          attributes: {},
          styles: {},
          children,
        },
      });

      expect(doc.root.children.length).toBe(500);
      expect(doc.getNode("wide-child-250")).toBeDefined();

      // Remove child #250
      const removeRes = doc.applyOperation({
        id: "remove-250",
        type: "remove-node",
        targetId: "wide-child-250",
        timestamp: Date.now(),
      });
      expect(removeRes.success).toBe(true);
      expect(doc.root.children.length).toBe(499);
      expect(doc.getNode("wide-child-250")).toBeUndefined();

      // Undo restoration
      expect(doc.undo()).toBe(true);
      expect(doc.root.children.length).toBe(500);
      expect(doc.getNode("wide-child-250")).toBeDefined();
      expect((doc.root.children[249] as ElementNode).id).toBe("wide-child-250");
    });
  });

  // =========================================================================
  // 8. MANIFEST VALIDATION FUZZING & SECURITY TRAVERSAL REJECTION
  // =========================================================================
  describe("Challenge 8: Manifest Validation Fuzzing & Security Traversal", () => {
    it.each([
      { desc: "null root", manifest: null, expectedDiag: DiagnosticCodes.PROJ_MALFORMED_FORMAT },
      { desc: "array root", manifest: [], expectedDiag: DiagnosticCodes.PROJ_MALFORMED_FORMAT },
      { desc: "empty name", manifest: { name: "", version: "1.0.0", schemaVersion: 1, entry: "App.nv" }, expectedDiag: DiagnosticCodes.PROJ_INVALID_CONFIG },
      { desc: "whitespace name", manifest: { name: "   ", version: "1.0.0", schemaVersion: 1, entry: "App.nv" }, expectedDiag: DiagnosticCodes.PROJ_INVALID_CONFIG },
      { desc: "illegal chars name", manifest: { name: "App<script>", version: "1.0.0", schemaVersion: 1, entry: "App.nv" }, expectedDiag: DiagnosticCodes.PROJ_INVALID_CONFIG },
      { desc: "invalid version", manifest: { name: "App", version: "v1", schemaVersion: 1, entry: "App.nv" }, expectedDiag: DiagnosticCodes.PROJ_INVALID_CONFIG },
      { desc: "unsupported schemaVersion", manifest: { name: "App", version: "1.0.0", schemaVersion: 2, entry: "App.nv" }, expectedDiag: DiagnosticCodes.PROJ_INVALID_CONFIG },
      { desc: "entry missing .nv", manifest: { name: "App", version: "1.0.0", schemaVersion: 1, entry: "App.js" }, expectedDiag: DiagnosticCodes.PROJ_INVALID_CONFIG },
      { desc: "entry directory traversal ..", manifest: { name: "App", version: "1.0.0", schemaVersion: 1, entry: "../secret/App.nv" }, expectedDiag: DiagnosticCodes.PROJ_INVALID_CONFIG },
      { desc: "entry absolute unix path", manifest: { name: "App", version: "1.0.0", schemaVersion: 1, entry: "/root/App.nv" }, expectedDiag: DiagnosticCodes.PROJ_INVALID_CONFIG },
      { desc: "entry windows drive letter", manifest: { name: "App", version: "1.0.0", schemaVersion: 1, entry: "C:\\App.nv" }, expectedDiag: DiagnosticCodes.PROJ_INVALID_CONFIG },
      { desc: "invalid settings type", manifest: { name: "App", version: "1.0.0", schemaVersion: 1, entry: "App.nv", settings: "not-an-object" }, expectedDiag: DiagnosticCodes.PROJ_INVALID_CONFIG },
      { desc: "invalid settings.targetBrowsers", manifest: { name: "App", version: "1.0.0", schemaVersion: 1, entry: "App.nv", settings: { targetBrowsers: [123] } }, expectedDiag: DiagnosticCodes.PROJ_INVALID_CONFIG },
      { desc: "invalid settings.mediaOptimization", manifest: { name: "App", version: "1.0.0", schemaVersion: 1, entry: "App.nv", settings: { mediaOptimization: "yes" } }, expectedDiag: DiagnosticCodes.PROJ_INVALID_CONFIG },
    ])("rejects adversarial manifest: $desc", ({ manifest, expectedDiag }) => {
      const res = validateProjectManifest(manifest);
      expect(res.valid).toBe(false);
      expect(res.diagnostics.some((d) => d.code === expectedDiag)).toBe(true);
    });

    it("accepts valid manifest with complete settings block and reports unknown advisory warnings", () => {
      const validWithWarning = {
        name: "My App",
        version: "2.1.0-beta.1",
        schemaVersion: 1,
        entry: "src/pages/Home.nv",
        settings: {
          theme: "dracula",
          targetBrowsers: ["chrome >= 90", "firefox >= 88"],
          mediaOptimization: true,
          experimentalTurbo: true, // Unknown setting
        },
        extraTopLevelKey: "advisory", // Unknown root key
      };

      const res = validateProjectManifest(validWithWarning);
      expect(res.valid).toBe(true);
      expect(res.manifest?.name).toBe("My App");
      // Check for advisory warnings
      const warnings = res.diagnostics.filter((d) => d.severity === "warning");
      expect(warnings.length).toBe(2);
      expect(warnings.some((w) => w.message.includes("experimentalTurbo"))).toBe(true);
      expect(warnings.some((w) => w.message.includes("extraTopLevelKey"))).toBe(true);
    });
  });

  // =========================================================================
  // 9. TRANSACTION ROLLBACK & UNTOUCHED VERSION INTEGRITY
  // =========================================================================
  describe("Challenge 9: Transaction Rollback & Invariant Conservation on Failures", () => {
    it("guarantees version number and undoStack are strictly untouched when operations fail", () => {
      const doc = new ProjectDocument({
        uri: "integrity.nv",
        version: 1,
        root: {
          id: "root",
          tag: "view",
          attributes: {},
          styles: {},
          children: [{ id: "c1", tag: "text", attributes: {}, styles: {}, children: [] }],
        },
      });

      const initialVersion = doc.version;
      const initialJson = JSON.stringify(doc.toJSON());
      expect(doc.canUndo).toBe(false);

      // Attempt 1: Target node doesn't exist
      const res1 = doc.applyOperation({
        id: "fail-1",
        type: "set-property",
        targetId: "ghost",
        key: "k",
        value: "v",
        timestamp: Date.now(),
      });
      expect(res1.success).toBe(false);
      expect(doc.version).toBe(initialVersion);
      expect(doc.canUndo).toBe(false);

      // Attempt 2: Duplicate ID insertion
      const res2 = doc.applyOperation({
        id: "fail-2",
        type: "insert-node",
        targetId: "root",
        index: 0,
        node: { id: "c1", tag: "text", attributes: {}, styles: {}, children: [] },
        timestamp: Date.now(),
      });
      expect(res2.success).toBe(false);
      expect(doc.version).toBe(initialVersion);
      expect(doc.canUndo).toBe(false);

      // Attempt 3: Out of bounds insertion index
      const res3 = doc.applyOperation({
        id: "fail-3",
        type: "insert-node",
        targetId: "root",
        index: 999,
        node: { id: "new-node", tag: "text", attributes: {}, styles: {}, children: [] },
        timestamp: Date.now(),
      });
      expect(res3.success).toBe(false);
      expect(doc.version).toBe(initialVersion);
      expect(doc.canUndo).toBe(false);

      // Attempt 4: Move root node
      const res4 = doc.applyOperation({
        id: "fail-4",
        type: "move-node",
        targetId: "root",
        newParentId: "c1",
        newIndex: 0,
        timestamp: Date.now(),
      });
      expect(res4.success).toBe(false);
      expect(doc.version).toBe(initialVersion);
      expect(doc.canUndo).toBe(false);

      // Verify JSON representation is 100% byte-for-byte identical
      expect(JSON.stringify(doc.toJSON())).toBe(initialJson);
    });
  });
});

