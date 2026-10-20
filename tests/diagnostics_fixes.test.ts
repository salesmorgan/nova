import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { applyCodeAction, type CodeAction } from "@nova/diagnostics";
import { applyFix, recoverTransactions, writeFileTransactional } from "@nova/web-engine";
import { createComponentRegistry, defineComponent, validateInstantiation } from "@nova/project-model";

describe("diagnostics fixes: applyCodeAction scopes edits to the target document", () => {
  const action: CodeAction = {
    id: "multi",
    title: "multi-file",
    kind: "quickfix",
    risk: "safe",
    applicability: "exact",
    edits: [
      { uri: "a.txt", start: 0, end: 5, newText: "AAA" },
      { uri: "b.txt", start: 12, end: 18, newText: "ZZZZZ" },
    ],
  };

  it("does not write another file's edit into the buffer", () => {
    const source = "hello world\nsecond line\n";
    const result = applyCodeAction(action, source, { uri: "a.txt" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // Only the a.txt edit is applied; b.txt's edit is not written into a.txt.
    expect(result.text).toBe("AAA world\nsecond line\n");
    expect(result.text).not.toContain("ZZZZZ");
    expect(result.applied.every((e) => e.uri === "a.txt")).toBe(true);
  });

  it("rejects an action with no edits for the target", () => {
    const source = "hello world\n";
    const result = applyCodeAction(action, source, { uri: "c.txt" });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("wrong-target");
  });

  it("rejects a multi-document action when no target uri is given", () => {
    const source = "hello world\nsecond line\n";
    const result = applyCodeAction(action, source);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("wrong-target");
  });

  it("still applies a single-document action without a target uri", () => {
    const single: CodeAction = {
      ...action,
      edits: [{ uri: "a.txt", start: 0, end: 5, newText: "AAA" }],
    };
    const result = applyCodeAction(single, "hello world\n");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.text).toBe("AAA world\n");
  });
});

/**
 * Make the commit of a journaled write fail, and return the undo.
 *
 * The commit is a rename into the target's directory. On Windows a read-only
 * *file* cannot be replaced by a rename; on POSIX it can - there the
 * *directory* has to be read-only, otherwise the write simply succeeds.
 */
function blockTheCommit(dir: string, target: string): () => void {
  if (process.platform === "win32") {
    fs.chmodSync(target, 0o444);
    return () => fs.chmodSync(target, 0o644);
  }
  fs.chmodSync(path.dirname(target), 0o555);
  return () => fs.chmodSync(path.dirname(target), 0o755);
}

describe("web-engine fixes: a failed journaled write is not rolled forward", () => {
  let dir = "";
  beforeEach(() => {
    dir = path.join(
      process.cwd(),
      `tmp-journal-fix-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
    );
    fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("leaves no journal entry when the commit fails", () => {
    const target = path.join(dir, "src", "index.nv");
    fs.writeFileSync(target, "original\n", "utf-8");
    const undo = blockTheCommit(dir, target);
    try {
      expect(() => writeFileTransactional(dir, target, "changed\n")).toThrow();
    } catch {
      // expected
    } finally {
      undo();
    }
    const jdir = path.join(dir, ".nova", "journal");
    const leftovers = fs.existsSync(jdir) ? fs.readdirSync(jdir) : [];
    expect(leftovers).toEqual([]);
    // The file keeps its original content.
    expect(fs.readFileSync(target, "utf-8")).toBe("original\n");
  });

  it("does not complete a failed fix during recovery", () => {
    const target = path.join(dir, "src", "index.nv");
    fs.writeFileSync(target, "original\n", "utf-8");
    const undo = blockTheCommit(dir, target);
    try {
      expect(() => writeFileTransactional(dir, target, "changed\n")).toThrow();
    } catch {
      // expected
    } finally {
      undo();
    }
    const report = recoverTransactions(dir);
    expect(report.recovered.some((r) => r.action === "rolled-forward")).toBe(false);
    expect(fs.readFileSync(target, "utf-8")).toBe("original\n");
  });
});

describe("project-model fixes: unknown component props are reported", () => {
  it("warns about a prop the component does not declare", () => {
    const definition = defineComponent({
      name: "Widget",
      props: { label: { type: "string", required: false } },
      template: { tag: "text", attributes: { content: "{label}" } },
    });
    const result = validateInstantiation(definition, { label: "x", totallyUnknown: 1 });
    expect(result.diagnostics.length).toBeGreaterThan(0);
    expect(result.diagnostics.some((d) => d.message.includes("totallyUnknown"))).toBe(true);
    // Unknown props are advisory, not errors.
    expect(result.valid).toBe(true);
  });

  it("does not warn for declared props or data-/aria- attributes", () => {
    const definition = defineComponent({
      name: "Widget2",
      props: { label: { type: "string", required: false } },
      template: { tag: "text", attributes: { content: "{label}" } },
    });
    const result = validateInstantiation(definition, {
      label: "x",
      "data-test": "1",
      "aria-label": "a",
    });
    expect(result.diagnostics).toEqual([]);
  });
});
