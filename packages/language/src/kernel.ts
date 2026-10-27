/**
 * The Rust kernel path for @nova/language (the break-away, step "the flag").
 *
 * `NOVA_LANGUAGE_KERNEL=1` routes the tokenize level through
 * `@nova/language-kernel-rs` (the Rust port that tests/parity.test.ts
 * proves byte-identical to this package). The TypeScript parser still
 * consumes the tokens, so the render semantics - diagnostics, fixes, all
 * of it - stay the TypeScript behavior while the hot lexing path runs
 * native. When the flag is off, the binary is missing, or the caller
 * passes a cancellation token (the native path cannot honor it), we stay
 * 1:1 on the TypeScript tokenizer - silent, boring fallback.
 */
import { createRequire } from "node:module";
import type { QuoteChar, Token } from "./index.js";

interface KernelRawToken {
  type: string;
  value: string;
  start: number;
  end: number;
  error?: string;
}

interface KernelModule {
  tokenizeSource: (source: string) => KernelRawToken[];
  parseSource?: (source: string) => unknown;
  /** The zero-copy wire (addon only): flat Int32Arrays + a values arena +
   * per-value offsets - token objects are built in JS without JSON.parse.
   * Returns null when unavailable (CLI fallback). */
  tokenizeBuf?: ((source: string) => KernelRawToken[]) | null;
}

const TOKEN_TYPES = new Set([
  "KEYWORD",
  "IDENTIFIER",
  "STRING",
  "NUMBER",
  "LBRACE",
  "RBRACE",
  "LPAREN",
  "RPAREN",
  "COLON",
  "COMMA",
  "EQUALS",
  "OPERATOR",
  "DOT",
  "ERROR",
  "EOF",
]);
const TOKEN_ERRORS = new Set(["UNTERMINATED_STRING", "UNEXPECTED_TOKEN"]);

let cached: KernelModule | null | undefined;

function loadKernelModule(): KernelModule | null {
  if (cached !== undefined) return cached;
  try {
    // Harmless path under both ESM (tests/dev) and the CJS build: the
    // Function body never references module-level bindings.
    const base =
      new Function("try { return import.meta.url } catch { return undefined }")() ??
      process.cwd() + "/";
    const k = createRequire(base)("@nova/language-kernel-rs") as KernelModule;
    if (typeof k.tokenizeSource !== "function") throw new Error("wrong shape");
    cached = k;
  } catch {
    cached = null;
  }
  return cached;
}

/** Test seams: forget the resolved kernel module. */
export function resetKernelCacheForTests(): void {
  cached = undefined;
}

export function kernelEnabled(): boolean {
  return process.env.NOVA_LANGUAGE_KERNEL === "1" && loadKernelModule() !== null;
}

function quoteAt(source: string, at: number): QuoteChar {
  return source.charCodeAt(at) === 39 ? "'" : "\"";
}

/**
 * Tokens from the Rust kernel, shaped exactly like the TypeScript `Token`s
 * (the parity contract, plus the derivable `quote` re-derived from the
 * source: `start` is the opening quote's offset). Returns null when the
 * kernel is off/unavailable - callers keep using the TS tokenizer.
 */
export function tokenizeViaKernel(source: string): Token[] | null {
  if (process.env.NOVA_LANGUAGE_KERNEL !== "1") return null;
  const kernel = loadKernelModule();
  if (!kernel) return null;
  let raw: KernelRawToken[];
  try {
    // The zero-copy fast path when the addon provides it, else JSON.
    raw = (kernel.tokenizeBuf?.(source)) ?? kernel.tokenizeSource(source);
  } catch {
    return null;
  }
  if (!Array.isArray(raw)) return null;
  const tokens: Token[] = [];
  for (const t of raw) {
    if (
      !TOKEN_TYPES.has(t.type) ||
      typeof t.start !== "number" ||
      typeof t.end !== "number"
    ) {
      return null; // anything off-contract falls straight back to TS
    }
    if (t.error !== undefined && !TOKEN_ERRORS.has(t.error)) return null;
    const tok: Token = {
      type: t.type as Token["type"],
      value: String(t.value),
      start: t.start,
      end: t.end,
    };
    if (t.error !== undefined) tok.error = t.error as Token["error"];
    if (t.type === "STRING" || t.error === "UNTERMINATED_STRING") {
      tok.quote = quoteAt(source, t.start);
    }
    tokens.push(tok);
  }
  return tokens;
}
