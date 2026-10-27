import { describe, it, expect, beforeAll } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { Parser, Tokenizer } from "@nova/language";

/** The Rust kernel crate + its parity CLI binary. */
const CRATE = path.resolve("packages/language-kernel-rs");
const EXE = path.join(
  CRATE,
  "target",
  "debug",
  process.platform === "win32" ? "nova-language-kernel.exe" : "nova-language-kernel"
);
const cargo = fs.existsSync(path.join(CRATE, "Cargo.toml")) && hasCommand("cargo");
const rustExeReady = fs.existsSync(EXE);

function hasCommand(cmd: string): boolean {
  try {
    spawnSync(cmd, ["--version"], { stdio: "ignore", shell: process.platform === "win32" });
    return true;
  } catch {
    return false;
  }
}

/** `.nv` fixtures: everything committed in the repo (fixture projects and
 * the phase-1 capture dirs), deduped by content so identical sources are
 * tokenized once. */
function collectFixtures(): { name: string; source: string }[] {
  const sources = new Map<string, string>();
  const dirs = fs
    .readdirSync(".")
    .filter((d) => d === "tests" || d.startsWith("phase1-fixcap-") || d.startsWith("tmp-"));
  const visit = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "node_modules" || entry.name === "runtime" || entry.name === "target") continue;
        visit(full);
      } else if (entry.name.endsWith(".nv")) {
        const source = fs.readFileSync(full, "utf-8");
        if (!sources.has(source)) sources.set(source, full);
      }
    }
  };
  for (const dir of dirs) visit(dir);
  // Inline edge cases the fixture corpus may not contain.
  const extra: [string, string][] = [
    ["unterminated double", 'view { text(content: "oops) }'],
    ["unterminated single", "view { text(content: 'oops) }"],
    ["crlf string continuation", '"a\\\r\nb"'],
    ["escape quote", 'text(content: "say \\"hi\\"")'],
    ["comments", "component App { // hidden\n state n = 0 }"],
    ["operators", "if n == 0 && m != 3 || n >= 2 < 5"],
    ["negative numbers", "state n = -2 + -0.5 + 3.75.12"],
    ["emoji", 'text(content: "\u{1F9CA}ry")'],
    ["lone ampersand if", "if n & 2 { }"],
    ["colon inside string", "text(content: \"a: b\")"],
    // Astral letters ARE valid identifiers on both engines ("𝓐x" = one
    // 2-unit identifier; lone surrogates are not representable as Rust
    // strings, so symbol-outside-string halves stay TS-only by design).
    ["astral letter identifier", "state \u{1D4D0}x = 1"],
  ];
  for (const [name, source] of extra) {
    if (!sources.has(source)) sources.set(source, `inline: ${name}`);
  }
  return [...sources.entries()].map(([source, name]) => ({ name, source }));
}

/** TS token -> the comparison shape (the derivable `quote` field dropped). */
function normalize(tsTokens: { type: string; value: string; start: number; end: number; error?: string }[]) {
  return tsTokens.map(({ type, value, start, end, error }) =>
    error === undefined ? { type, value, start, end } : { type, value, start, end, error }
  );
}

describe.skipIf(!cargo || !rustExeReady)("the Rust language kernel matches the TypeScript tokenizer (byte parity)", () => {
  let fixtures: { name: string; source: string }[] = [];

  beforeAll(() => {
    execFileSync("cargo", ["build", "-q"], { cwd: CRATE, stdio: "pipe" });
    fixtures = collectFixtures();
  });

  it("has a fixture corpus", () => {
    expect(fixtures.length).toBeGreaterThan(10);
  });

  it.each(collectFixtures().map((f) => [f.name, f.source] as const))("matches on %s", (name, source) => {
    const out = spawnSync(EXE, { input: source, encoding: "utf-8" });
    expect(out.status).toBe(0);
    const rust = normalize(JSON.parse(out.stdout!) as never);
    const ts = normalize(new Tokenizer(source).tokenize() as never);
    // String comparison for readable diffs (only after normalization puts
    // both arrays into the same key order).
    if (JSON.stringify(ts) !== JSON.stringify(rust)) {
      const first = ts.findIndex((t, i) => JSON.stringify(t) !== JSON.stringify(rust[i]));
      throw new Error(
        `parity drift on ${name} at token ${first}: TS=${JSON.stringify(ts[first] ?? null)} ` +
          `Rust=${JSON.stringify(rust[first] ?? null)}`
      );
    }
    expect(true).toBe(true);
  });

  /** The TS parse result -> the normalized comparison shape (diagnostics as
   * `{code,start,end}` plus a `position` so different ranges are distinct). */
  function normalizeParse(ts: {
    componentName?: string;
    props?: { name: string; defaultValue?: unknown }[];
    state?: { name: string; initialValue: unknown; load?: string }[];
    root?: unknown;
    diagnostics: { code: string; primary?: { start?: number; end?: number } }[];
  }) {
    return {
      componentName: ts.componentName ?? null,
      props: ts.props ?? [],
      state: ts.state ?? [],
      root: ts.root ?? null,
      diagnostics: ts.diagnostics.map((d) => ({
        code: d.code,
        start: d.primary?.start ?? -1,
        end: d.primary?.end ?? -1,
      })),
    };
  }

  /** Key-order-independent JSON (TS and Rust walk objects in different
   * orders; the values must not differ). */
  function stable(v: unknown): string {
    if (Array.isArray(v)) return `[${v.map(stable).join(",")}]`;
    if (v && typeof v === "object") {
      const keys = Object.keys(v as object).sort();
      return `{${keys.map((k) => `${JSON.stringify(k)}:${stable((v as Record<string, unknown>)[k])}`).join(",")}}`;
    }
    return JSON.stringify(v ?? null);
  }

  it.each(collectFixtures().map((f) => [f.name, f.source] as const))("parser matches on %s", (name, source) => {
    const out = spawnSync(EXE, ["parse"], { input: source, encoding: "utf-8" });
    expect(out.status).toBe(0);
    const rust = JSON.parse(out.stdout!);
    const tsResult = new Parser(new Tokenizer(source).tokenize() as never).parse() as never;
    if (stable(normalizeParse(tsResult)) !== stable(rust)) {
      throw new Error(
        `parser parity drift on ${name}:\n  TS   =${stable(normalizeParse(tsResult))}\n  Rust =${stable(rust)}`
      );
    }
    expect(true).toBe(true);
  });
});
