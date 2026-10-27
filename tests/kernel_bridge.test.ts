import { describe, it, expect, beforeAll } from "vitest";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { Parser, Tokenizer } from "@nova/language";
// @ts-expect-error - the Rust kernel's Node loader (CJS, no README vodoo).
import kernel from "@nova/language-kernel-rs";

/** The Rust kernel crate. */
const CRATE = path.resolve("packages/language-kernel-rs");
const EXE = path.join(
  CRATE,
  "target",
  "debug",
  process.platform === "win32" ? "nova-language-kernel.exe" : "nova-language-kernel"
);
const kernelReady = fs.existsSync(EXE);

/** A small representative corpus (edge cases included). */
function corpus(): { name: string; source: string }[] {
  return [
    { name: "hello", source: "component App { view { text(content: \"hi\") } }" },
    { name: "state + props", source: "component App { props title = \"x\"; state n = 0 view { text(content: title) } }" },
    { name: "for + if", source: "component Items { state xs = [] view { for x in xs { text(content: x) } if xs.length == 0 { text(content: \"empty\") } } }" },
    { name: "unterminated string", source: 'view { text(content: "oops) }' },
    { name: "bad style", source: "view { text(style: {color: red}) }" },
    { name: "operators", source: "if n == 0 && m != 3 || n >= 2 < 5 { }" },
    { name: "negative numbers", source: "state n = -2 + -0.5 + 3.75.12" },
  ];
}

/** Key-order-independent JSON (TS and Rust serialize objects in different
 * key orders; only the values must agree). */
function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(",")}]`;
  if (v && typeof v === "object") {
    const keys = Object.keys(v as object).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${stable((v as Record<string, unknown>)[k])}`).join(",")}}`;
  }
  return JSON.stringify(v ?? null);
}

describe.skipIf(!kernelReady)("the @nova/language-kernel-rs loader bridge", () => {
  let mode: string = "cli";
  beforeAll(() => {
    mode = kernel.currentKernelMode();
  });

  it("loads the best available kernel (the real addon when built, else the CLI stand-in)", () => {
    expect(["addon", "cli"]).toContain(mode);
  });

  it.each(corpus().map((f) => [f.name, f.source] as const))("tokenizes %s exactly like TS", (name, source) => {
    const rust = kernel.tokenizeSource(source) as never[];
    const ts = (new Tokenizer(source).tokenize() as { quote?: unknown }[]).map(({ quote: _q, ...rest }) => rest);
    expect(stable(rust)).toBe(stable(ts));
  });

  it.each(corpus().map((f) => [f.name, f.source] as const))("parses %s exactly like TS", (name, source) => {
    const tsRaw = new Parser(new Tokenizer(source).tokenize() as never).parse() as {
      componentName?: string;
      props?: unknown[];
      state?: unknown[];
      root?: unknown;
      diagnostics: { code: string; primary?: { start?: number; end?: number } }[];
    };
    const ts = {
      componentName: tsRaw.componentName ?? null,
      props: tsRaw.props ?? [],
      state: tsRaw.state ?? [],
      root: tsRaw.root ?? null,
      diagnostics: tsRaw.diagnostics
        .map((d) => ({ code: d.code, start: d.primary?.start ?? -1, end: d.primary?.end ?? -1 }))
        .filter((d, i, all) => all.findIndex((x) => x.code === d.code && x.start === d.start && x.end === d.end) === i),
    };
    // The kernel emits diagnostics flat ({code,start,end}); TS nests the
    // range under `primary`. Accept both shapes on the Rust side.
    const rustRaw = kernel.parseSource(source) as {
      componentName?: string;
      props?: unknown[];
      state?: unknown[];
      root?: unknown;
      diagnostics: { code: string; start?: number; end?: number; primary?: { start?: number; end?: number } }[];
    };
    const rust = {
      componentName: rustRaw.componentName ?? null,
      props: rustRaw.props ?? [],
      state: rustRaw.state ?? [],
      root: rustRaw.root ?? null,
      diagnostics: rustRaw.diagnostics.map((d) => ({ code: d.code, start: d.start ?? d.primary?.start ?? -1, end: d.end ?? d.primary?.end ?? -1 })),
    };
    expect(stable(rust)).toBe(stable(ts));
  });

  it("NOVA_KERNEL_BIN pins the binary the loader uses (and missing -> null)", () => {
    const probe = spawnSync(EXE, ["tokenize"], { input: "", encoding: "utf-8" });
    expect(probe.status).toBe(0);
    // Exercise the loader in a fresh child process per env: vite-node keeps
    // import bindings alive, so cache-clearing tricks don't apply here.
    const script = `const k = require(process.env.KERNEL_DIR); console.log(k.currentKernelMode())`;
    const run = (env: NodeJS.ProcessEnv) =>
      spawnSync(process.execPath, ["-e", script], {
        encoding: "utf-8",
        env: { ...process.env, KERNEL_DIR: CRATE, ...env },
      });
    // With the real addon staged, every env still resolves it; without the
    // addon, a pinned-missing binary means "no kernel".
    const addonStaged = fs.existsSync(path.join(CRATE, "nova.node"));
    const miss = run({ NOVA_KERNEL_BIN: path.join(CRATE, "no-such-kernel.exe") });
    expect(miss.status).toBe(0);
    expect(miss.stdout?.trim()).toBe(addonStaged ? "addon" : "null");
    const pinned = run({ NOVA_KERNEL_BIN: path.join(CRATE, "target", "debug", "nova-language-kernel.exe") });
    expect(pinned.status).toBe(0);
    expect(pinned.stdout?.trim()).toBe(addonStaged ? "addon" : "cli");
  });

  it("the addon wire functions exist in the compiled lib (feature gate is `addon`)", () => {
    const lib = fs.readFileSync(path.join(CRATE, "src", "lib.rs"), "utf-8");
    expect(lib).toContain('pub mod load_node;');
    const node = fs.readFileSync(path.join(CRATE, "src", "load_node.rs"), "utf-8");
    expect(node).toContain("tokenize_json");
    expect(node).toContain("parse_json");
  });
});
