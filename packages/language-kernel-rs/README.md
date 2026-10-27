# `@nova/language-kernel-rs` — the native language kernel (step 1 of the break-away)

This is the Rust extraction of Nova's identity core: the `.nv` tokenizer and
parser, ported **1:1** from `packages/language/src/index.ts` so the two
compilers are interchangeable.

Status (shipped so far):

- **Tokenizer** — full port, byte-identical (see the parity bullet).
- **Parser** — full port: the element tree, alias/void/positional tables,
  attribute + style parsing (incl. duplicates, raw-style rejection, dotted
  paths), `if`/`else`/`for` directives with expression gathering and loop
  options, `state`/props (+`load(` URLs), the `page` shorthand, the bare
  entry, and the `NOVA-LANG-*` diagnostic `(code, start, end)` stream with
  the TS dedupe rule. 21 Rust unit tests.
- **Byte parity is proven both ways** — `tests/parity.test.ts` runs every
  `.nv` source in the repo (fixture projects + the phase-1 capture corpus +
  inline edge cases) through **both engines** at both levels: 31/31 green
  (16 tokenizer, 15 parser). The key contract: same token types/values/
  offsets/error kinds; same root tree with same insertion-ordered
  attributes/styles; same diagnostics in the same order; the same
  componentName/props/state. Numbers are JS-encoded (integers stay
  integral; NaN/Infinity round-trip as strings on both sides).

Not yet (the ordered remainder of the extraction):

1. **napi-rs bridge** — `@napi-rs/cli` build step producing
   `language-kernel-rs/nova_language_kernel.<abi>.node`, exported as
   `@nova/language-kernel-rs`, with a feature flag so `@nova/language` can
   fall back to the TS implementation until parity is proven everywhere.
   (The parity CLI binary is the temporary stand-in for the addon.)
2. **Perf bench** — the language slice of `bench:perf` wired to the native
   build so the speedup is measured, not assumed.
3. **The flattening** — flip the default to the native kernel in
   `packages/language`, keep the TS path as an escape hatch.

Build locally: `cd packages/language-kernel-rs && cargo test` (and
`cargo build -q` for the parity CLI). Rust release:
`cargo build --release` (the `.cdylib` artifact is what the napi step
will wrap).
