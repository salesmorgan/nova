/**
 * @nova/language-kernel-rs - the Rust language kernel for Node.
 *
 * Load order:
 *   1. the native napi addon (`./nova.node`, built with `build:addon`)
 *   2. the parity-CLI binary (`nova-language-kernel`) as its stand-in;
 *      found under the crate's target/ dir or via NOVA_KERNEL_BIN.
 * When neither exists, loader() returns null and callers stay on the
 * TypeScript kernel (@nova/language). Every result is JSON shaped exactly
 * like the TypeScript engine's output (the parity contract).
 */
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

let cached = undefined;

function cliCandidates() {
  // NOVA_KERNEL_BIN wins outright so tests and deployments can pin it.
  const exe = process.platform === "win32" ? ".exe" : "";
  const pinned = process.env.NOVA_KERNEL_BIN;
  const list = pinned
    ? [pinned]
    : [
        path.join(__dirname, "nova-language-kernel" + exe),
        path.join(__dirname, "target", "release", "nova-language-kernel" + exe),
        path.join(__dirname, "target", "debug", "nova-language-kernel" + exe),
      ];
  return list;
}

function kernelMode() {
  if (cached) return cached.mode;
  try {
    // The addon is a sibling .node; failing to load it must not throw.
    const addon = require("./nova.node");
    if (addon && typeof addon.tokenizeJson === "function" && typeof addon.parseJson === "function") {
      cached = { mode: "addon", addon, run: (mode, source) =>
        mode === "parse" ? addon.parseJson(source) : addon.tokenizeJson(source) };
      return cached.mode;
    }
  } catch {
    /* fall through to the CLI */
  }
  for (const candidate of cliCandidates()) {
    try {
      if (fs.existsSync(candidate)) {
        const bin = candidate;
        cached = {
          mode: "cli",
          bin,
          run: (mode, source) =>
            execFileSync(bin, [mode], {
              input: source,
              encoding: "utf8",
              maxBuffer: 512 * 1024 * 1024,
            }),
        };
        return cached.mode;
      }
    } catch {
      /* keep searching */
    }
  }
  cached = { mode: null, run: null };
  return cached.mode;
}

/** "addon" | "cli" | null (null = stay on the TypeScript kernel). */
function currentKernelMode() {
  return kernelMode();
}

/**
 * Tokenize a `.nv` source through the Rust kernel.
 * @param {string} source raw source text (UTF-16 offsets preserved)
 */
function tokenizeSource(source) {
  if (!kernelMode()) throw new Error("no Rust language kernel available (build the addon or the parity CLI)");
  return JSON.parse(cached.run("tokenize", source));
}

/**
 * Parse a `.nv` source through the Rust kernel: `{root, diagnostics,
 * componentName, props, state}` - the TypeScript-shaped subset.
 * @param {string} source raw source text
 */
function parseSource(source) {
  if (!kernelMode()) throw new Error("no Rust language kernel available (build the addon or the parity CLI)");
  return JSON.parse(cached.run("parse", source));
}

/** The zero-copy token wire: flat `Int32Array`s + a values arena + offsets
 * (addon only; null when the CLI fallback is the kernel). */
const TOKEN_TYPES = ["KEYWORD", "IDENTIFIER", "STRING", "NUMBER", "LBRACE", "RBRACE", "LPAREN", "RPAREN", "COLON", "COMMA", "EQUALS", "OPERATOR", "DOT", "ERROR", "EOF"];
const TOKEN_ERRORS = ["UNTERMINATED_STRING", "UNEXPECTED_TOKEN"];

function tokenizeBuf(source) {
  if (!kernelMode() || cached.mode !== "addon" || typeof cached.addon.tokenizeBuf !== "function") return null;
  const b = cached.addon.tokenizeBuf(source);
  const out = new Array(b.types.length);
  for (let i = 0; i < b.types.length; i++) {
    const tok = {
      type: TOKEN_TYPES[b.types[i]],
      value: b.values.slice(b.valueOffsets[i], b.valueOffsets[i + 1]),
      start: b.starts[i],
      end: b.ends[i],
    };
    if (b.errors[i] >= 0) tok.error = TOKEN_ERRORS[b.errors[i]];
    out[i] = tok;
  }
  return out;
}

module.exports = { currentKernelMode, tokenizeSource, parseSource, tokenizeBuf, debugInfo: () => ({ mode: cached && cached.mode, bin: cached && cached.bin ? String(cached.bin) : null }) };
