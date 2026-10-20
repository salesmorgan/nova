import * as fs from "node:fs";
import * as path from "node:path";
import { describe, it, expect, afterEach } from "vitest";
import {
  applyCodeAction,
  applyUndoEdits,
  computeTextHash,
  validateTextEdits,
} from "@nova/diagnostics";
import type { CodeAction, TextEdit } from "@nova/diagnostics";
import { Parser, Tokenizer } from "@nova/language";
import { applyFix, undoFix } from "@nova/web-engine";
import { fixProject } from "@nova/cli";

const createdDirs: string[] = [];

function tmpDir(prefix: string): string {
  const dir = path.join(
    process.cwd(),
    `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`
  );
  fs.mkdirSync(dir, { recursive: true });
  createdDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of createdDirs.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

function parseSource(source: string, uri = "App.nv") {
  const tokens = new Tokenizer(source).tokenize();
  return new Parser(tokens, uri, 1, 1).parse();
}

function action(id: string, edits: TextEdit[], overrides: Partial<CodeAction> = {}): CodeAction {
  return {
    id,
    title: id,
    kind: "quickfix",
    risk: "safe",
    applicability: "exact",
    edits,
    ...overrides,
  };
}

describe("computeTextHash", () => {
  it("is deterministic and distinguishes content", () => {
    expect(computeTextHash("hello")).toBe(computeTextHash("hello"));
    expect(computeTextHash("hello")).not.toBe(computeTextHash("world"));
    expect(computeTextHash("")).toHaveLength(16);
  });
});

describe("applyCodeAction", () => {
  it("applies a single insertion and reports an inverse", () => {
    const source = "abc";
    const result = applyCodeAction(
      action("insert", [{ uri: "a.nv", start: 3, end: 3, newText: "!" }]),
      source
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.text).toBe("abc!");
    const undone = applyUndoEdits(result.inverse, result.text);
    expect(undone.ok).toBe(true);
    if (undone.ok) expect(undone.text).toBe(source);
  });

  it("applies multiple edits with correct offsets and inverts exactly", () => {
    const source = "abcdef";
    const result = applyCodeAction(
      action("multi", [
        { uri: "a.nv", start: 1, end: 3, newText: "XY" },
        { uri: "a.nv", start: 4, end: 5, newText: "" },
      ]),
      source
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.text).toBe("aXYdf");
    const undone = applyUndoEdits(result.inverse, result.text);
    expect(undone.ok).toBe(true);
    if (undone.ok) expect(undone.text).toBe("abcdef");
  });

  it("rejects stale document versions", () => {
    const result = applyCodeAction(
      action("stale", [{ uri: "a.nv", start: 0, end: 1, newText: "z", expectedDocumentVersion: 2 }]),
      "abc",
      { documentVersion: 1 }
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("stale-version");
  });

  it("rejects stale text hashes", () => {
    const source = "abc";
    const result = applyCodeAction(
      action("stale-hash", [
        { uri: "a.nv", start: 0, end: 1, newText: "z", expectedTextHash: "deadbeefdeadbeef" },
      ]),
      source,
      { textHash: computeTextHash(source) }
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("stale-hash");
  });

  it("rejects out-of-bounds edits", () => {
    const result = applyCodeAction(action("oob", [{ uri: "a.nv", start: 0, end: 99, newText: "x" }]), "abc");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("out-of-bounds");
  });

  it("rejects overlapping edits", () => {
    const result = applyCodeAction(
      action("overlap", [
        { uri: "a.nv", start: 0, end: 2, newText: "x" },
        { uri: "a.nv", start: 1, end: 3, newText: "y" },
      ]),
      "abc"
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("overlapping-edits");
  });

  it("rejects manual / open-help actions with no edits", () => {
    const manual = applyCodeAction(
      action("m", [], { applicability: "manual" }),
      "abc"
    );
    expect(manual.ok).toBe(false);
    if (!manual.ok) expect(manual.reason).toBe("no-edits");

    const help = applyCodeAction(
      action("h", [{ uri: "a.nv", start: 0, end: 0, newText: "x" }], { kind: "open-help" }),
      "abc"
    );
    expect(help.ok).toBe(false);
  });
});

describe("validateTextEdits", () => {
  it("accepts adjacent non-overlapping edits", () => {
    expect(
      validateTextEdits(
        [
          { uri: "a.nv", start: 0, end: 1, newText: "x" },
          { uri: "a.nv", start: 1, end: 2, newText: "y" },
        ],
        3
      )
    ).toEqual({ ok: true });
  });
});

describe("language fix producers", () => {
  it("offers a safe fix for an unterminated double-quoted string", () => {
    const source = 'component App { render { text(content: "oops) } } }';
    const result = parseSource(source);
    const diag = result.diagnostics.find((d) => d.code === "NOVA-LANG-1003");
    expect(diag).toBeDefined();
    const fix = diag!.fixes?.find((f) => f.risk === "safe");
    expect(fix).toBeDefined();
    expect(fix!.edits![0].newText).toBe('"');

    const applied = applyCodeAction(fix!, source);
    expect(applied.ok).toBe(true);
    if (!applied.ok) return;
    expect(applied.text).toBe(`${source}"`);
  });

  it("matches the opening single quote", () => {
    const source = "component App { render { text(content: 'oops) } } }";
    const result = parseSource(source);
    const diag = result.diagnostics.find((d) => d.code === "NOVA-LANG-1003");
    const fix = diag!.fixes![0];
    expect(fix.edits![0].newText).toBe("'");
  });

  it("offers a review fix converting a raw style string, plus an open-help action", () => {
    const source = 'component App { render { view(style: "color: red; font-size: 12px") {} } }';
    const result = parseSource(source);
    const diag = result.diagnostics.find((d) => d.title === "Raw style attribute rejected");
    expect(diag).toBeDefined();
    const convert = diag!.fixes?.find((f) => f.kind === "quickfix");
    expect(convert).toBeDefined();
    expect(convert!.risk).toBe("review");
    const reopen = diag!.fixes?.find((f) => f.kind === "open-help");
    expect(reopen).toBeDefined();

    const applied = applyCodeAction(convert!, source);
    expect(applied.ok).toBe(true);
    if (!applied.ok) return;
    expect(applied.text).toContain('style_color: "red", style_font_size: "12px"');
    expect(applied.text).not.toContain('style: "color: red');
  });
});

describe("applyFix / undoFix (web-engine)", () => {
  it("writes a fix atomically, leaves no journal artifacts, and undoes exactly", () => {
    const projectDir = tmpDir("fix-engine");
    const file = path.join(projectDir, "App.nv");
    const original = 'component App { render { text(content: "oops) } } }';
    fs.writeFileSync(file, original, "utf-8");

    const fix = parseSource(original).diagnostics.find((d) => d.code === "NOVA-LANG-1003")!.fixes![0];
    const applied = applyFix({ projectDir, uri: "App.nv", action: fix });
    expect(applied.ok).toBe(true);
    if (!applied.ok) return;
    expect(fs.readFileSync(file, "utf-8")).toBe(`${original}"`);

    const jdir = path.join(projectDir, ".nova", "journal");
    expect(fs.existsSync(jdir) ? fs.readdirSync(jdir) : []).toEqual([]);

    const undone = undoFix(projectDir, "App.nv", applied.inverse);
    expect(undone.ok).toBe(true);
    expect(fs.readFileSync(file, "utf-8")).toBe(original);
  });

  it("refuses to apply a fix outside the project root", () => {
    const projectDir = tmpDir("fix-engine");
    const fix = action("x", [{ uri: "a.nv", start: 0, end: 0, newText: "x" }]);
    const result = applyFix({ projectDir, uri: "../escape.nv", action: fix });
    expect(result.ok).toBe(false);
  });
});

describe("fixProject (CLI)", () => {
  function makeProject(source: string): { projectDir: string; file: string } {
    const projectDir = tmpDir("fix-cli");
    fs.mkdirSync(path.join(projectDir, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(projectDir, "nova.project.json"),
      JSON.stringify({ name: "Fix", version: "0.1.0", schemaVersion: 1, entry: "src/App.nv" }),
      "utf-8"
    );
    const file = path.join(projectDir, "src", "App.nv");
    fs.writeFileSync(file, source, "utf-8");
    return { projectDir, file };
  }

  it("lists fixes without applying them in dry-run mode", () => {
    const source = 'component App {\n  render {\n    text(content: "oops)\n  }\n}\n';
    const { projectDir, file } = makeProject(source);

    const plan = fixProject(projectDir);
    expect(plan.exitCode).toBe(0);
    expect(plan.applied).toEqual([]);
    expect(plan.available.length).toBeGreaterThanOrEqual(1);
    expect(fs.readFileSync(file, "utf-8")).toBe(source);
  });

  it("applies safe fixes and clears the diagnostic", () => {
    const source = 'component App {\n  render {\n    text(content: "oops)\n  }\n}\n';
    const { projectDir, file } = makeProject(source);

    const result = fixProject(projectDir, { apply: true });
    expect(result.exitCode).toBe(0);
    expect(result.applied.length).toBe(1);
    expect(result.applied[0].code).toBe("NOVA-LANG-1003");
    expect(fs.readFileSync(file, "utf-8")).toContain('"oops)"');

    const after = fixProject(projectDir);
    expect(after.applied).toEqual([]);
  });

  it("reports an unknown code as a config error", () => {
    const { projectDir } = makeProject("component App { render { view() {} } }");
    const result = fixProject(projectDir, { code: "NOVA-NOPE-0000" });
    expect(result.exitCode).toBe(2);
    expect(result.configError).toContain("Unknown diagnostic code");
  });
});
