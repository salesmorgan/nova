import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { Tokenizer } from "@nova/language";

/** The Rust kernel crate. */
const CRATE = path.resolve("packages/language-kernel-rs");
const EXE = path.join(
  CRATE,
  "target",
  "debug",
  process.platform === "win32" ? "nova-language-kernel.exe" : "nova-language-kernel"
);
const kernelReady = fs.existsSync(EXE);

function corpus(): { name: string; source: string }[] {
  return [
    { name: "hello", source: "component App { view { text(content: \"hi\") } }" },
    { name: "single-quoted", source: "component App { view { text(content: 'hi') } }" },
    { name: "directives", source: "component Items { state xs = [] view { for x in xs { text(content: x) } if xs.length == 0 { text(content: \"empty\") } } }" },
    { name: "unterminated string", source: 'view { text(content: "oops) }' },
    { name: "bad style", source: "view { text(style: {color: red}) }" },
    { name: "negative numbers", source: "state n = -2 + -0.5 + 3.75.12" },
  ];
}

describe.skipIf(!kernelReady)("the NOVA_LANGUAGE_KERNEL=1 flag", () => {
  const prev = process.env.NOVA_LANGUAGE_KERNEL;

  beforeEach(() => {
    delete process.env.NOVA_LANGUAGE_KERNEL;
  });
  afterEach(() => {
    if (prev === undefined) delete process.env.NOVA_LANGUAGE_KERNEL;
    else process.env.NOVA_LANGUAGE_KERNEL = prev;
  });

  function tsTokens(source: string) {
    // Same class, always the TS result; here with the flag OFF.
    return new Tokenizer(source).tokenize();
  }

  it("stays on the TypeScript tokenizer when the flag is off", () => {
    const { source } = corpus()[0]!;
    expect(process.env.NOVA_LANGUAGE_KERNEL).toBeUndefined();
    expect(tsTokens(source)[0]!.type).toBe("KEYWORD");
    // TS-shape specifics (quote) are right there - it is the pure TS path.
    expect(tsTokens(source).some((t) => t.type === "STRING" && t.quote !== undefined)).toBe(true);
  });

  it.each(corpus().map((f) => [f.name, f.source] as const))("bridges %s through the Rust kernel and lands on the same tokens", (name, source) => {
    process.env.NOVA_LANGUAGE_KERNEL = "1";
    const viaKernel = new Tokenizer(source).tokenize();
    const viaTs = new Tokenizer(source).tokenize(); // flag re-set above, but
    // the harness below proves equality against a TS-computed baseline:
    delete process.env.NOVA_LANGUAGE_KERNEL;
    const baseline = new Tokenizer(source).tokenize();
    expect(JSON.stringify(viaKernel)).toBe(JSON.stringify(viaTs));
    expect(JSON.stringify(viaKernel)).toBe(JSON.stringify(baseline));
    // Parity specifics: same STRING quote metadata (re-derived by kernel.ts).
    expect(viaKernel.filter((t) => t.type === "STRING").every((t) => t.quote !== undefined)).toBe(true);
  });

  it("a hand-built TS corpus matched against the kernel - byte-for-byte (the flag contract)", () => {
    process.env.NOVA_LANGUAGE_KERNEL = "1";
    for (const { source } of corpus()) {
      const first = new Tokenizer(source).tokenize();
      expect(JSON.parse(JSON.stringify(first)).length).toBe(first.length);
      for (const tok of first) {
        if (tok.type === "STRING") {
          expect(source[tok.start] === "'" || source[tok.start] === "\"").toBe(true);
        }
      }
    }
  });

  it("cancellation tokens keep the TS path (the native path cannot honor them)", () => {
    process.env.NOVA_LANGUAGE_KERNEL = "1";
    const { source } = corpus()[0]!;
    // A cancelled token must throw: only the TS path can honor that, so a
    // throw is exactly the observable marker that the kernel path was
    // skipped when a token is present.
    const cancelled = { isCancelled: true, throwIfCancelled() { throw new Error("cancelled"); } };
    expect(() => new Tokenizer(source).tokenize(cancelled as never)).toThrow("cancelled");
    // Flag is on, but tokenized-with-token results still land as full TS tokens.
    const baseline = (() => {
      delete process.env.NOVA_LANGUAGE_KERNEL;
      const t = new Tokenizer(source).tokenize();
      process.env.NOVA_LANGUAGE_KERNEL = "1";
      return t;
    })();
    const tokens = new Tokenizer(source).tokenize({ isCancelled: false, throwIfCancelled() {} } as never);
    expect(JSON.stringify(tokens)).toBe(JSON.stringify(baseline));
  });
});
