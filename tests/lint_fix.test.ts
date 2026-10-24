import { describe, expect, it, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { lintProjectFiles } from "../packages/cli/src/lint.js";

/**
 * F-09 follow-up: `nova lint --fix`.
 *
 * Lint offers the CodeActions its diagnostics already carry:
 * - the parser's safe "insert matching quote" for an unterminated string
 *   (NOVA-LANG-1003), reachable from real source files, and
 * - the structural rules' fixes for hand-built trees (NOVA-LANG-2011's
 *   `<view>` rename, reachable from SDK/merge-produced trees).
 *
 * Fixes are dry-run by default and written only with `--apply`, journal-backed
 * through the shared applyFix engine, with the current file hash stamped onto
 * the offered edits at application time (a moved file is never half-edited).
 */

const dirs: string[] = [];

function makeProject(source: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nova-lint-fix-"));
  fs.writeFileSync(path.join(dir, "nova.project.json"), JSON.stringify({ name: "T", version: "0.1.0", schemaVersion: 1, entry: "src/index.nv" }));
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(path.join(dir, "src", "index.nv"), source);
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
  dirs.length = 0;
});

describe("lint --fix", () => {
  it("the unterminated string rule offers the matching-quote fix", () => {
    const dir = makeProject('component App { render { view { text(content: "x) } } }');
    const result = lintProjectFiles(dir, { fix: true });
    const candidate = result.fixCandidates.find((c) => c.code === "NOVA-LANG-1003");
    expect(candidate).toBeDefined();
    expect(candidate!.title).toContain("quote");
    // Dry run: the file is untouched by the fix pass.
    expect(result.appliedFixes).toEqual([]);
    expect(fs.readFileSync(path.join(dir, "src", "index.nv"), "utf-8")).not.toContain('content: "x"');
  });

  it("--fix --apply writes the fix and the offer disappears", () => {
    const dir = makeProject('component App { render { view { text(content: "x) } } }');
    const first = lintProjectFiles(dir, { fix: true, apply: true });
    expect(first.appliedFixes).toHaveLength(1);
    const source = fs.readFileSync(path.join(dir, "src", "index.nv"), "utf-8");
    // The safe fix inserts the closing quote at the string's end boundary
    // rather than guessing the author's intended extent.
    expect(source.trimEnd().endsWith('"')).toBe(true);

    const second = lintProjectFiles(dir, { fix: true, apply: true });
    expect(second.fixCandidates.find((c) => c.code === "NOVA-LANG-1003")).toBeUndefined();
  });

  it("--code filters the offered fixes", () => {
    const dir = makeProject('component App { render { view { text(content: "x) } } }');
    const otherCode = lintProjectFiles(dir, { fix: true, code: "NOVA-LANG-2011" });
    expect(otherCode.fixCandidates).toEqual([]);
    const exact = lintProjectFiles(dir, { fix: true, code: "NOVA-LANG-1003" });
    expect(exact.fixCandidates.map((c) => c.code)).toEqual(["NOVA-LANG-1003"]);
  });

  it("applies against the current file even after an external change", () => {
    const dir = makeProject('component App { render { view { text(content: "x) } } }');
    lintProjectFiles(dir, { fix: true });
    // Someone rewrites the file before the apply pass: the application path
    // re-lints and stamps the hash of what is on disk now, so the insertion
    // lands at the new offset, never the stale one.
    fs.writeFileSync(path.join(dir, "src", "index.nv"), 'component App { render { view { text(content: "y) } } }');
    const second = lintProjectFiles(dir, { fix: true, apply: true });
    expect(second.appliedFixes).toHaveLength(1);
    expect(fs.readFileSync(path.join(dir, "src", "index.nv"), "utf-8")).toContain('content: "y) } } }"');
  });
});
