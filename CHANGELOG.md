# Changelog

All notable changes to Nova are documented here. Format based on
[Keep a Changelog](https://keepachangelog.com/); this project has not
versioned releases yet, so everything lands under Unreleased.

## [Unreleased]

### Added
- **The zero-copy token wire ships (the last measured word on the kernel-vs-TS question).** `tokenizeBuf` in the addon returns the token stream as flat `Int32Array` fields + one values arena + per-value offsets - no per-token JSON serialization in Rust, no `JSON.parse` in JS; `@nova/language-kernel-rs#tokenizeBuf` decodes them to exact TS-shaped tokens and `@nova/language`'s flag path prefers it over the JSON wire whenever the addon is present. Remeasured into the bench: the wire cost drops ~2.5x (0.201 -> 0.082 ms p50 on 2.5 KB, 3.56 -> 1.48 ms on 40 KB); isolated from the decode loop the addon call is 0.41 ms on 40 KB (~1.6x TS). The remaining measured gap is the JS-side Token-object decode (~70 ns/token), which is only removable by a buffer-consuming TS parser - the flattening is still not speed-justified, so `NOVA_LANGUAGE_KERNEL=1` stays opt-in and the default stays TS. `docs/PERFORMANCE_BUDGET.md` carries the updated table and the defined next step.
- **The language perf bench ships with an honest verdict (break-away step 5).** `node bench/perf-budget.mjs --language-only` (also embedded in the `--json` report) measures tokenize on the TS engine vs the Rust kernel over a 2.5 KB project source and a 40 KB nested source: the kernel's JSON-string wire format measures ~8-14x slower (TS 0.017/0.252 ms p50 vs Rust 0.225/3.83 ms) even after the bench drove two kernel fixes (the per-token O(n²) `utf16_slice` rescan and an astral identifier slice bug; a hand-rolled token-JSON writer cut the addon ~2.5x). Consequence recorded in `docs/PERFORMANCE_BUDGET.md`: the `NOVA_LANGUAGE_KERNEL=1` flag stays opt-in and the TS engine stays the default until a zero-copy wire format (typed-array offsets + values arena) lands - the kernel's value is the break-away, not yet speed. Parity corpus grows an astral-letter identifier case; symbol-outside-string surrogate halves stay TS-only (lone surrogates are not valid Rust `String` values - documented drift).
- **The flag ships: `NOVA_LANGUAGE_KERNEL=1` lexes `.nv` through the Rust kernel (break-away step 4).** With the flag on and the kernel available, `Tokenizer.tokenize` returns the native Rust tokens (the `quote` metadata is re-derived from the source, so the TS `Token` shape is exact); the TS parser still consumes those identical tokens, so diagnostics and fixes stay TypeScript-semantic. Fallbacks are total and silent: flag off, kernel missing, kernel-time error, or a cancellation token in the call (the native path cannot honor mid-stream cancellation) all land on the TS tokenizer. Covered by `tests/kernel_flag.test.ts` (9 checks: off = TS, on = byte-equal to TS, cancellation = TS).
- **The real native addon builds and loads (break-away step 3 complete).** With VS Build Tools (VC++ x64) installed, `cargo build --release --features addon` under the msvc toolchain + `scripts/stage-addon.cjs` stages `nova.node`, and the `@nova/language-kernel-rs` loader reports mode `addon` - the true napi path clouds through every bridge/flag/parity suite; the CLI-binary stand-in stays as the fallback everywhere the addon is missing (CI runners reproduce the addon with the same two commands).
- **The Rust language kernel takes its first byte-parity-verified step (the break-away, step 1+2).** `packages/language-kernel-rs` is a Rust crate with the `.nv` tokenizer AND parser ported 1:1 from `@nova/language` - and `tests/parity.test.ts` proves byte-parity over every `.nv` source in the repo (fixture projects, the phase-1 capture corpus, inline edge cases) with both engines: 31/31 green (16 tokenizer, 15 parser). Contract: same token stream and element tree (insertion-ordered attributes/styles, JS-number encoding), same `NOVA-LANG-*` diagnostic (code, range) stream with the TS dedupe rule, same componentName/props/state. The suite drives a small parity CLI (`src/main.rs`, stdin in, `tokenize`/`parse` JSON out) and skips itself where `cargo`/the binary is missing.
- **The engine boundary is verified and fenced (the Nova-only runtime).** The shell strips `NODE_OPTIONS`/`NODE_PATH` from the sidecar's environment so the vendored Node cannot be bootstrapped into anything external; the sidecar verifies at boot that the running engine binary and its own bundle match the hashes in `runtime.json` (and ships them in the `ready` payload as the `engine` identity) - a mismatch or a missing-but-expected vendored runtime fails closed with a "reinstall Nova" message instead of silently falling back to the system `node`. `package-runtime.mjs` enforces the engine floor (`NOVA_NODE_MIN_MAJOR`, default 20). Covered by `tests/engine_identity.test.ts` and the doctor engine check now surfaces as "Nova engine".
- **Background removal without any installs (MED-03).** The built-in `builtin-chroma` adapter is always registered: `nova media cutout <image> --adapter builtin-chroma` (or through `POST /__nova_api/media/cutout`) removes even backgrounds in-process - sharp decodes, the border color is voted (quantized) and a stack-based flood fill clears it, so Nova itself stays Python-free and dependency-free for the vast majority of product shots, screenshots and logos; busy photos can still opt into a segmentation model runtime (`--adapter rembg`).
- **Background removal ships its first runtime (MED-03).** `nova media cutout <image> --adapter rembg` runs a user-installed `rembg` (`pip install rembg`) - the model adapter the pipeline was designed for. The tool is probed with an actionable install hint when missing, the argv is planned and run **without a shell**, `--tool/--tool-arg/--model` adapt to wrapper scripts and Windows `.cmd` shims, tool-args honor quoted paths with spaces, and the cutout is stored under `assets/cutouts/` with the original untouched. The Studio gets the same through `POST /__nova_api/media/cutout`; `nova doctor` and a no-adapter call leave clear config errors behind. Covered by `tests/rembg_adapter.test.ts` (8: plan/probe/e2e/broken-runtime/missing-runtime/REST).
- **Idle plugin workers are reaped (GAP-RT-01).** `NodePluginWorker` now respawns lazily: a plugin worker with no pending calls is terminated after `PERFORMANCE_LIMITS.pluginWorkerIdleTimeoutMs` (60 s) and restarted on the next call, so sleeping plugins no longer hold worker threads. Off by default for injected hosts; the DevServer enables it.
- **Optional public `latest.json` hosting on GitHub Pages (A1).** `apps/desktop/scripts/publish-update-pages.mjs` publishes the release artifacts and the signed manifest into the `update/` subtree of a git branch (typically `gh-pages`), preserving the rest of the branch and skipping no-op runs; the release workflow calls it behind the `NOVA_UPDATE_GHPAGES` repository variable. `sign-windows.mjs` also signs from the certificate store (`NOVA_SIGN_CERT_THUMBPRINT`) and accepts the PFX as base64 content.
- **Roadmap bookkeeping:** GAP-EXT-01 (page contributions), GAP-RT-01, and the D3/P2 rows are recorded DONE now that the work shipped; the full gate is 1449 unit tests + 28 browser e2e.
- 
- **`nova deploy` dry run + deterministic zip target (GAP-DEP-01).** `nova deploy --dry-run` plans the deployment after the target and environment alone: no export, no external tool, nothing recorded. The new `zip` target packs the exported site with a self-contained store-mode zip writer: entries sorted, one fixed DOS timestamp, no compression - so building the same site twice produces byte-identical release artifacts. A project without `nova.deploy.toml` now deploys to a default empty `production` environment.
- **Cross-origin LQIP in the desktop preview (GAP-MED-01).** The sidecar passes two pure read-and-compute image utilities (`POST /__nova_api/media/lqip`, `/media/image-info`) through to the preview origin; every other `/__nova_api` route stays gated there. The image assistants work in the preview window too.
- **CI perf-budget gate.** CI grows a `perf-budget` job (Windows) running `pnpm bench:perf` against `docs/PERFORMANCE_BUDGET.md` on every PR and push.
**Out-of-order streaming SSR (F-11 v4).** SSR rules may carry a
  `stream` render alongside the string `render`; the ProdServer answers those
  routes progressively - the page shell (route registry + client stream shim,
  no inline templates) leaves first, and each route fragment flows as its own
  script chunk the moment its render finishes, in completion order. These
  responses have no `content-length` and no etag cache; a mid-stream failure
  destroys the connection while a pre-shell failure is a 500. `nova dev --ssr`
  exposes this by default (selectable per pattern), and the string-render
  path (etag / If-None-Match / 304 / concurrent single-flight) is unchanged.
- **Plugin page contributions (GAP-EXT-01).** A plugin's manifest may declare
  `contributes.components`; usable components are discovered, registered on
  the project graph (deduplicated, stamped into route-fragment and ISR cache
  keys) and render like any custom component. Malformed manifests, mismatched
  `apiVersion` (supports v1) and invalid specs surface as warnings with
  diagnostics instead of blocking the build.
- **Preview-origin isolation (GAP-SEC-04 Phase B) for the desktop shell.**
  The preview webview loads through a sidecar proxy on a second loopback
  port; `/__nova_api/*` and the Studio surfaces are blocked there (only the
  page-side recorder POSTs pass) while the Studio keeps full access on the
  DevServer origin. The cross-origin DOM bridge now travels over a server
  relay (`POST /__nova_preview/send` + `EventSource
  /__nova_preview/events?role=...`), so selection, drag, highlight, scroll
  and navigate commands work when the preview runs in its own Tauri window.
- **Local cert / update-signing tooling** for the desktop shell:
  `pnpm cert:dev` (self-signed code-signing certificate + PFX export),
  `pnpm update:key` (Ed25519 signing key under `apps/desktop/.secrets/`),
  and `pnpm update:host` (build + sign `latest.json` and serve installers
  for a true end-to-end `nova update` check with a fake current version).
- **Perf budget harness** (`pnpm bench:perf`): asserts the desktop sidecar's
  idle memory/CPU and the save-to-diagnostics latency budget from
  `docs/PERFORMANCE_BUDGET.md` (observed this cycle: ~46.5 MB idle RSS,
  0.0% idle CPU, 7.2 ms p95 save-to-diagnostics).

### Unchanged on purpose
- The embedded preview iframe path (Studio inside the browser and the
  Playwright suite) still uses `postMessage`; the relay is desktop-only.
  Integer-bearing Studio endpoints keep their origin gating; motion, media,
  assets and analytics endpoints behave as before.
