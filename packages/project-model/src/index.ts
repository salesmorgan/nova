/**
 * @nova/project-model
 * Implements the Unified Project Model, Document Structure, Stable Identities,
 * Atomic Document Operations, and In-Memory Reversible History.
 * Reference: Section 4 & 12 of Complete_Architecture_for_Your_Own_Technology_Stack.pdf
 */

import { DiagnosticCodes } from "@nova/diagnostics";

export interface NovaProjectManifest {
  name: string;
  version: string;
  schemaVersion: number;
  entry: string;
  settings?: {
    theme?: string;
    targetBrowsers?: string[];
    mediaOptimization?: boolean;
  };
}

export interface ElementNode {
  id: string; // Stable UUID or deterministic component identifier
  tag: string;
  attributes: Record<string, string | number | boolean>;
  styles: Record<string, string | number>;
  children: Array<ElementNode | string>;
  parentId?: string;
}

export interface DocumentModel {
  uri: string;
  version: number;
  root: ElementNode;
}

export type OperationType =
  | "set-property"
  | "set-style"
  | "insert-node"
  | "remove-node"
  | "move-node";

export interface BaseOperation {
  id: string;
  type: OperationType;
  targetId: string;
  timestamp: number;
}

export interface SetPropertyOperation extends BaseOperation {
  type: "set-property";
  key: string;
  value: string | number | boolean;
  previousValue?: string | number | boolean;
}

export interface SetStyleOperation extends BaseOperation {
  type: "set-style";
  property: string;
  value: string | number;
  previousValue?: string | number;
}

export interface InsertNodeOperation extends BaseOperation {
  type: "insert-node";
  node: ElementNode;
  index: number;
}

export interface RemoveNodeOperation extends BaseOperation {
  type: "remove-node";
  removedNode?: ElementNode;
  previousIndex?: number;
}

export interface MoveNodeOperation extends BaseOperation {
  type: "move-node";
  newParentId: string;
  newIndex: number;
  previousParentId?: string;
  previousIndex?: number;
}

export type DocumentOperation =
  | SetPropertyOperation
  | SetStyleOperation
  | InsertNodeOperation
  | RemoveNodeOperation
  | MoveNodeOperation;

export interface TransactionResult {
  success: boolean;
  revision: number;
  error?: string;
  diagnosticCode?: string;
}

export class ProjectDocument {
  private document: DocumentModel;
  private readonly nodeIndex = new Map<string, ElementNode>();
  private readonly undoStack: DocumentOperation[] = [];
  private readonly redoStack: DocumentOperation[] = [];

  constructor(document: DocumentModel) {
    this.document = document;
    this.reindex(this.document.root);
  }

  public get model(): Readonly<DocumentModel> {
    return {
      uri: this.document.uri,
      version: this.document.version,
      root: JSON.parse(JSON.stringify(this.document.root)),
    };
  }

  public get version(): number {
    return this.document.version;
  }

  public getNode(id: string): ElementNode | undefined {
    return this.nodeIndex.get(id);
  }

  private reindex(node: ElementNode, parentId?: string): void {
    node.parentId = parentId;
    this.nodeIndex.set(node.id, node);
    for (const child of node.children) {
      if (typeof child !== "string") {
        this.reindex(child, node.id);
      }
    }
  }

  private unindex(node: ElementNode): void {
    this.nodeIndex.delete(node.id);
    for (const child of node.children) {
      if (typeof child !== "string") {
        this.unindex(child);
      }
    }
  }

  /**
   * Apply an atomic operation with inverse recorded for undo/redo.
   */
  public applyOperation(op: DocumentOperation): TransactionResult {
    const target = this.nodeIndex.get(op.targetId);
    if (!target && op.type !== "insert-node") {
      return {
        success: false,
        revision: this.document.version,
        error: `Target node with ID '${op.targetId}' not found.`,
        diagnosticCode: DiagnosticCodes.PROJ_DUPLICATE_IDENTITY,
      };
    }

    switch (op.type) {
      case "set-property": {
        op.previousValue = target!.attributes[op.key];
        target!.attributes[op.key] = op.value;
        break;
      }
      case "set-style": {
        op.previousValue = target!.styles[op.property];
        target!.styles[op.property] = op.value;
        break;
      }
      case "insert-node": {
        // Validate duplicate node ID
        if (this.nodeIndex.has(op.node.id)) {
          return {
            success: false,
            revision: this.document.version,
            error: `Duplicate node ID '${op.node.id}' already exists in document.`,
            diagnosticCode: DiagnosticCodes.PROJ_DUPLICATE_IDENTITY,
          };
        }

        const parent = this.nodeIndex.get(op.targetId);
        if (!parent) {
          return {
            success: false,
            revision: this.document.version,
            error: `Parent node '${op.targetId}' does not exist for insertion.`,
            diagnosticCode: DiagnosticCodes.LANG_INVALID_NESTING,
          };
        }
        parent.children.splice(op.index, 0, op.node);
        this.reindex(op.node, parent.id);
        break;
      }
      case "remove-node": {
        const parent = target!.parentId ? this.nodeIndex.get(target!.parentId) : undefined;
        if (!parent) {
          return {
            success: false,
            revision: this.document.version,
            error: "Cannot remove root node without a parent.",
            diagnosticCode: DiagnosticCodes.LANG_INVALID_NESTING,
          };
        }
        const idx = parent.children.indexOf(target!);
        if (idx !== -1) {
          op.previousIndex = idx;
          op.removedNode = target;
          parent.children.splice(idx, 1);
          this.unindex(target!);
        }
        break;
      }
      case "move-node": {
        const newParent = this.nodeIndex.get(op.newParentId);
        if (!newParent) {
          return {
            success: false,
            revision: this.document.version,
            error: `Target parent '${op.newParentId}' not found.`,
            diagnosticCode: DiagnosticCodes.LANG_INVALID_NESTING,
          };
        }

        // Prevent cycle: Cannot move a node into itself or any of its descendants
        if (this.isDescendantOf(newParent, target!)) {
          return {
            success: false,
            revision: this.document.version,
            error: `Cannot move node '${target!.id}' into itself or its descendant.`,
            diagnosticCode: DiagnosticCodes.LANG_INVALID_NESTING,
          };
        }

        const oldParent = target!.parentId ? this.nodeIndex.get(target!.parentId) : undefined;
        if (!oldParent) {
          return {
            success: false,
            revision: this.document.version,
            error: "Cannot move root node.",
            diagnosticCode: DiagnosticCodes.LANG_INVALID_NESTING,
          };
        }

        const oldIdx = oldParent.children.indexOf(target!);
        if (oldIdx === -1) {
          return {
            success: false,
            revision: this.document.version,
            error: "Node not found in current parent.",
            diagnosticCode: DiagnosticCodes.LANG_INVALID_NESTING,
          };
        }

        op.previousParentId = oldParent.id;
        op.previousIndex = oldIdx;

        // Perform move atomically
        oldParent.children.splice(oldIdx, 1);
        newParent.children.splice(op.newIndex, 0, target!);
        target!.parentId = newParent.id;
        break;
      }
    }

    this.document.version++;
    this.undoStack.push(op);
    this.redoStack.length = 0; // Clear redo upon new operation

    return {
      success: true,
      revision: this.document.version,
    };
  }

  private isDescendantOf(potentialDescendant: ElementNode, ancestor: ElementNode): boolean {
    if (potentialDescendant.id === ancestor.id) return true;
    let curr = potentialDescendant.parentId ? this.nodeIndex.get(potentialDescendant.parentId) : undefined;
    while (curr) {
      if (curr.id === ancestor.id) return true;
      curr = curr.parentId ? this.nodeIndex.get(curr.parentId) : undefined;
    }
    return false;
  }

  public undo(): boolean {
    const op = this.undoStack.pop();
    if (!op) return false;

    const target = this.nodeIndex.get(op.targetId);
    if (!target && op.type !== "remove-node") return false;

    switch (op.type) {
      case "set-property": {
        if (op.previousValue !== undefined) {
          target!.attributes[op.key] = op.previousValue;
        } else {
          delete target!.attributes[op.key];
        }
        break;
      }
      case "set-style": {
        if (op.previousValue !== undefined) {
          target!.styles[op.property] = op.previousValue;
        } else {
          delete target!.styles[op.property];
        }
        break;
      }
      case "insert-node": {
        const parent = this.nodeIndex.get(op.targetId);
        if (parent) {
          const idx = parent.children.indexOf(op.node);
          if (idx !== -1) {
            parent.children.splice(idx, 1);
            this.unindex(op.node);
          }
        }
        break;
      }
      case "remove-node": {
        if (op.removedNode && op.previousIndex !== undefined) {
          const parent = op.removedNode.parentId ? this.nodeIndex.get(op.removedNode.parentId) : undefined;
          if (parent) {
            parent.children.splice(op.previousIndex, 0, op.removedNode);
            this.reindex(op.removedNode, parent.id);
          }
        }
        break;
      }
      case "move-node": {
        if (op.previousParentId !== undefined && op.previousIndex !== undefined) {
          const currentParent = this.nodeIndex.get(op.newParentId);
          const originalParent = this.nodeIndex.get(op.previousParentId);
          if (currentParent && originalParent) {
            const idx = currentParent.children.indexOf(target!);
            if (idx !== -1) {
              currentParent.children.splice(idx, 1);
              originalParent.children.splice(op.previousIndex, 0, target!);
              target!.parentId = originalParent.id;
            }
          }
        }
        break;
      }
    }

    this.document.version++;
    this.redoStack.push(op);
    return true;
  }

  public redo(): boolean {
    const op = this.redoStack.pop();
    if (!op) return false;

    const target = this.nodeIndex.get(op.targetId);
    if (!target && op.type !== "insert-node") return false;

    switch (op.type) {
      case "set-property": {
        target!.attributes[op.key] = op.value;
        break;
      }
      case "set-style": {
        target!.styles[op.property] = op.value;
        break;
      }
      case "insert-node": {
        const parent = this.nodeIndex.get(op.targetId);
        if (parent) {
          parent.children.splice(op.index, 0, op.node);
          this.reindex(op.node, parent.id);
        }
        break;
      }
      case "remove-node": {
        if (op.removedNode && op.previousIndex !== undefined) {
          const parent = op.removedNode.parentId ? this.nodeIndex.get(op.removedNode.parentId) : undefined;
          if (parent) {
            parent.children.splice(op.previousIndex, 1);
            this.unindex(op.removedNode);
          }
        }
        break;
      }
      case "move-node": {
        const currentParent = target!.parentId ? this.nodeIndex.get(target!.parentId) : undefined;
        const targetParent = this.nodeIndex.get(op.newParentId);
        if (currentParent && targetParent) {
          const idx = currentParent.children.indexOf(target!);
          if (idx !== -1) {
            currentParent.children.splice(idx, 1);
            targetParent.children.splice(op.newIndex, 0, target!);
            target!.parentId = targetParent.id;
          }
        }
        break;
      }
    }

    this.document.version++;
    this.undoStack.push(op);
    return true;
  }
}
