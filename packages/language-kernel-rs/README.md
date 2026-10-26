# `@nova/language-kernel-rs` — the native language kernel (step 1 of the break-away)

This is the Rust extraction of Nova's identity core: the `.nv` tokenizer and
parser, ported **1:1** from `packages/language/src/index.ts` so the two
compilers are interchangeable.

Status (shipped in this scaffold):

- **Tokenizer** — full port. Every rule is identical to the TypeScript
  version: token types (`KEYWORD … EOF`), the keyword set, the
  multi-character-operator rule (`==` never becomes two `=`), string escapes
  (incl. the CRLF line continuation), the negative-number rule (`-2`, `-0.5`,
  and `-` + `.digit`), the two `ERROR` kinds (`UNTERMINATED_STRING`,
  `UNEXPECTED_TOKEN`), and **UTF-16 code-unit offsets** so a Rust token is
  byte-identical to a TypeScript token.
- **Rust unit tests** — 9 cases mirroring the TS tokenizer behavior, green
  via `cargo test`.
- **Byte parity is proven** — `tests/parity.test.ts` tokenizes every `.nv`
  source in the repo (fixture projects + the phase-1 capture corpus + inline
  edge cases: unterminated strings, CRLF continuation, escapes, emoji,
  operator mixes, stray `&`) with **both** engines and requires identical
  type/value/offset/error output. 16/16 green. The crate ships a small
  parity CLI (`src/main.rs`: stdin in, token JSON out) that the suite
  drives; when `cargo` or the debug binary is missing the suite skips
  itself (same pattern as the browser e2e).
- **Crate layout** — `cdylib + rlib`, the library is dependency-free
  (only the parity CLI uses serde_json), exactly like the TS kernel.
  `release` builds with LTO.

Not yet (the ordered remainder of the extraction):

1. **Parser port** — the TS `Parser` (element tree, attributes, state/props,
   `NOVA-LANG-*` diagnostics with the same codes/anchors/fingerprints).
2. **napi-rs bridge** — `@napi-rs/cli` build step producing
   `language-kernel-rs/nova_language_kernel.<abi>.node`, exported as
   `@nova/language-kernel-rs`, with a feature flag so `@nova/language` can
   fall back to the TS implementation until parity is proven everywhere.
   (The parity CLI binary is the temporary stand-in for the addon.)
3. **Perf bench** — the language slice of `bench:perf` wired to the native
   build so the speedup is measured, not assumed.
4. **The flattening** — flip the default to the native kernel in
   `packages/language`, keep the TS path as an escape hatch.

Build locally: `cd packages/language-kernel-rs && cargo test`.
Rust release: `cargo build --release` (the `.cdylib` artifact is what the
napi step will wrap).
