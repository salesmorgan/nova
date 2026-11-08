# `@nova/language-kernel-rs` â€” the native language kernel (step 1 of the break-away)

This is the Rust extraction of Nova's identity core: the `.nv` tokenizer and
parser, ported **1:1** from `packages/language/src/index.ts` so the two
compilers are interchangeable.

Status (shipped so far):

- **Tokenizer** â€” full port, byte-identical (see the parity bullet).
- **Parser** â€” full port: the element tree, alias/void/positional tables,
  attribute + style parsing (incl. duplicates, raw-style rejection, dotted
  paths), `if`/`else`/`for` directives with expression gathering and loop
  options, `state`/props (+`load(` URLs), the `page` shorthand, the bare
  entry, and the `NOVA-LANG-*` diagnostic `(code, start, end)` stream with
  the TS dedupe rule. 21 Rust unit tests.
- **Byte parity is proven both ways** â€” `tests/parity.test.ts` runs every
  `.nv` source in the repo (fixture projects + the phase-1 capture corpus +
  inline edge cases) through **both engines** at both levels: 31/31 green
  (16 tokenizer, 15 parser). The key contract: same token types/values/
  offsets/error kinds; same root tree with same insertion-ordered
  attributes/styles; same diagnostics in the same order; the same
  componentName/props/state. Numbers are JS-encoded (integers stay
  integral; NaN/Infinity round-trip as strings on both sides).

Not yet (the ordered remainder of the extraction):

1. ~~Perf bench~~ **SHIPPED (2026-10, the honest outcome).** The language
   slice of `bench:perf` (`node bench/perf-budget.mjs --language-only`)
   measures both engines on the same corpus. Result (addon mode, 200
   samples): TS p50 0.016 ms vs Rust 0.082 ms (zero-copy wire; JSON wire was 0.201) on a 2.5 KB source, 0.324 ms
   vs 3.83 ms on 40 KB - the JSON-string wire format loses to the TS engine
   by ~8-14x regardless of the (now fixed) quadratic `utf16_slice` rescan.
   The default stays TS; the flag stays opt-in; flipping the default waits
   for a zero-copy wire (typed-array offsets + a values arena). The bench
   also surfaced a drift: lone surrogate halves (e.g. emoji 0x1F9CA) are
   NOT representable as Rust `String` values, so symbol-outside-string
   sources keep their TS-only shape (strings/indexes match everywhere
   else). Details in `docs/PERFORMANCE_BUDGET.md`.
2. **The flattening - ON HOLD** pending the zero-copy wire; the TS engine
   stays the default and the escape hatch.
3. **Render engine, slice 3 - SHIPPED (the break-away, step 2).** `render.rs`
   emits HTML5 from the kernel's own AST with the exact conventions of
   `WebCompiler.renderNode` for static subtrees, the directive slice AND
   component expansion: the element catalog
   mapping (heading levels, header-in-table -> `th`, void tags, unknown ->
   `div`), the attribute pipeline (content/label, safe event/submit/model
   attributes, widget/stylesheet islands, table controllers), the URL and
   CSS sanitizers, inline styles, the component kit (card/field/stat/badge/
   icon/dialog with the full icon set), the motion attribute and custom
   component fallback wrappers - plus **interpolation** (`{var}` + dotted
    paths, `data-nova-tmpl-*` / `data-nova-bind` runtime markers), the `if`
    directive (both branches emitted, active branch inlined, `data-nova-branch`
    templates) and the `for` directive (loop scopes with `index` /
    `{each}_index`, numeric collections, virtualization with a 20-item slice,
    the `tbody` variant inside tables) - plus **component expansion**
    (`ComponentResolver`, prop defaults merged with object-spread semantics,
    `fillSlots` slot outlets, the 32-level expansion guard with the
    `<!-- Max component expansion depth reached -->` comment) - and
    **responsive style keys** (`md_padding`-style overrides: dropped from the
    inline `style` attribute on the renderNode-direct surface exactly like
    the TS renderer outside `compile()`, plus the page-level
    `ResponsiveRegistry` (`collect`/`build_css`) for the native-server
    compile path, byte-mirroring `collectResponsiveStyles` +
    `buildResponsiveCss`). Documented
    limitation: collection objects via `serde_json` lose insertion order,
    so object loops are next. The gate is a **differential parity harness**
    (`tests/kernel_render.test.ts`, 65 fixtures): every source runs through
    BOTH ecosystems - the TS `Parser` + `WebCompiler.renderNode` (scope
    threaded as the 6th arg, resolver from the same parsed registry) and
    the kernel's own parse + emitter - and the two HTML strings must be
    byte-identical. The parity CLI's `render` mode takes the scope AND the
    component registry (`nova-language-kernel.exe render`, stdin = source +
    `\n\n\n` + `{"scope":{...},"components":{Tag: "**.nv source**"}}` or a
    plain scope object -> `{"ok":true,"html"}` /
    `{"ok":false,"kind":"dynamic:<why>"}`).

4. **Native dev server, slice 1 - SHIPPED (the break-away, step 3).**
   `src/serve.rs` is a tokio HTTP server on `127.0.0.1` mirroring the
   standalone-entry preview path of the TS `DevServer`: every GET route
   renders the entry `.nv` fresh (the kernel's own parser + emitter) with
   `X-Nova-Status: fresh`; a failed render serves the last good preview with
   `stale-preview`, else the byte-identical TS "Nova Build Diagnostics" page;
   `/__nova_live` is the SSE channel (`data: connected`, then `data: reload`
   per update); `/__nova_api/status|/__nova_status` is the status JSON;
   `POST /__nova_api/reload` applies new source atomically (render-first, so
   a broken source is rejected, never current). Point of the wire: the exe
   `nova-language-kernel serve <entry.nv> --port N`. The body HTML carries a
   minimal slice-1 page shell - the TS `compileToHtml`/`wrapHtml` document
   is its own later differential slice. Still refused (server slices 2+):
   the file watcher (the reload API replaces it), the Studio page/API, the
   project-pipeline routes, `/assets/**` statics and islands bundling.
   Six integration tests drive the real socket (fresh/stale/diag, status,
   404s, reload round-trip, SSE reload).

   **Server slice 2 (the file watcher) ships too:** `watch_entry` polls the
   entry file's `(mtime, len)` signature (300ms in the CLI) and on change
   re-reads the source, bumps the version and broadcasts `data: reload` -
   the TS watcher -> `notifyUpdate` behaviour (the watch never validates;
   the next GET renders and either goes `fresh` or serves `stale-preview`).
   The CLI wires it after `nova_serve` (`Ctrl+C` stops both); the same test
   drives disk edits directly and live-verified over real HTTP: a good edit
   serves fresh new content, a broken edit keeps the last good preview.

   **Server slice 3 ships (the surviving native surface):** manifest routes
   (`--route /about=About.nv`, read fresh from disk per request, the TS
   `routeEntryFile` flow; unmatched paths keep the standalone-entry
   semantics), `/assets/**` served from `--project dir` with canonicalized
   traversal defence and content-types by extension, and
   `/__nova_api/analyze` over the kernel parser (`componentName`, the
   diagnostic codes mapped into the TS shape - severity `error` until the
   kernel carries severities - parseMs and the TS 400/413 body contract).
   The socket tests cover all three surfaces.

   Slice 2 also fixed a **TS engine hang**: the kernel tokenizer splits
   `===` into `==` + `=`, and a lone `=` in a condition sent the TS
   `tokenizeCondition` into an infinite loop (OOM) - any `===`/`!==`
   condition hanged the renderer. Both engines now emit the lone `=` as an
   op token the parser ignores.

The **flag ships** (the last dependency before the flattening):
`packages/language/src/kernel.ts` routes `Tokenizer.tokenize` through this
crate when `NOVA_LANGUAGE_KERNEL=1` and the loader resolves (addon first,
CLI binary second). The derivable `quote` metadata is re-derived from the
source so the TS `Token` shape stays exact; the TS parser still consumes
the tokens (identical by construction), so semantics don't move until the
flattening does. Covered by `tests/kernel_flag.test.ts`.

The **napi-rs bridge ships** (step "the .node addon"): `src/load_node.rs`
exposes `tokenizeJson`/`parseJson` to Node (strings in, TS-shaped JSON out -
no object schemas to keep in sync), gated behind the cargo `addon` feature
because linking a Node addon needs the msvc toolchain (or a `libnode.dll`
for gnu). The Node loader `index.js` (exports `@nova/language-kernel-rs`)
tries the addon (`nova.node`, staged by `scripts/stage-addon.cjs`), then
falls back to the parity-CLI binary (`target/{release,debug}/...` or the
`NOVA_KERNEL_BIN` pin), and reports `null` when neither exists so callers
stay on the TypeScript kernel. Covered by `tests/kernel_bridge.test.ts`
(loader mode, both-level parity on a corpus, `NOVA_KERNEL_BIN` pin +
missing - kernel = null).

**The real addon builds and loads** on this machine now (VS Build Tools
installed with the VC++ workload): `rustup run
stable-x86_64-pc-windows-msvc cargo build --release --features addon` then
`node scripts/stage-addon.cjs` -> `nova.node` (~460 KB), and the loader
reports mode `addon`; all bridge/flag/parity suites pass against the true
native path. The staged artifact is gitignored (a build output); CI
runners reproduce it with the same two commands under an msvc toolchain.

Build locally: `cd packages/language-kernel-rs && cargo test` (and
`cargo build -q` for the parity CLI). Rust release:
`cargo build --release` (the `.cdylib` artifact is what the napi step
will wrap).


## The native dev server (step 3)

`src/serve.rs` is a tokio HTTP server mirroring the standalone preview path of
the TS `DevServer`:

- `nova-language-kernel serve <entry.nv> [--port N] [--route /p=File.nv ...]
  [--project dir]` binds `127.0.0.1:N`, re-reads the entry on every GET (fresh)
  and serves the last good preview (`X-Nova-Status: stale-preview`) when the
  render fails; with no history it serves the byte-identical TS "Nova Build
  Diagnostics" page (`X-Nova-Status: error`).
- `GET /__nova_live` is the SSE reload channel; `POST /__nova_api/reload`
  applies new source to the running server (render validated first);
  `GET /__nova_api/status` reports the server state JSON;
  `GET /__nova_api/analyze` parses a snippet (`POST` body) like the LSP;
  the file watcher (`watch_entry`, slice 2) polls the entry and broadcasts.
- Manifest `--route` paths render their `.nv` file fresh per request;
  `/assets/**` serves `<project>/assets` (path-traversal safe, content-type
  table).

## The compileToHtml document wrap (step 3, slice 4)

`compose_document` (serve.rs) mirrors the TS `wrapHtml` shell byte-for-byte
under the standalone-server defaults: dark palette (`wrapHtml` defaults), the
page CSS kit, the always-on action dispatcher and module runtimes
(`generated_runtime.rs` — cooked template literals extracted from
`@nova/web-engine/index.ts` by `tools/extract-generated-runtime.js`), toggleable
live reload / studio bridge, marker-gated dialog + islands runtimes, and the
responsive stylesheet from the render's `ResponsiveRegistry`
(`html_body_for_document` renders with `compileToHtml`'s semantics: responsive
styles route into the registry as `data-nv-r` nodes, studio bridge carries
`data-nova-id` attributes). Gate:
`tests/kernel_serve.test.ts` compares `compileToHtml(root, {title,
enableLiveReload, enableStudioBridge})` against
`nova-language-kernel document` (stdin = `.nv` + `\n\n\n` + options JSON)
byte-for-byte.

**Slice 4a (the reactivity manifest stores) ships too:** the `document` wire
decodes `enableReactivity/stores/state/contract/realtime/loads` and
`compose_reactivity` mirrors the TS `reactivityScript` — the runtime body with
the stores/state/contract/realtime/loads JSON blobs spliced in at the TS
interpolation points (`safe_json_for_script` = `JSON.stringify(value ?? {})`
with `<`,`>`,`&`,U+2028,U+2029 neutralized; the store blobs keep the exact
`{loading,data,error}` key order through hand serialization). The render scope
is `mergeScope(stores, state)` (`document_render_scope`: store initial values
in scope everywhere, state wins on collision) and `serde_json` runs with
`preserve_order` so object key order matches the TS wire. The embedded
`validateNovaValue` is minified by the exact TS pipeline (esbuild ts strip at
esnext with `void 0` restored, then a js minify pass — esbuild's TS loader
rewrites `undefined` to `void 0`, which would change the minifier's
identifier assignment). Serve mode gained `--stores <file.json>`.

**Slice 5 (Studio core) ships the `/__nova_studio` page and the gated API:**
`STUDIO_SHELL_TEMPLATE` is extracted from the TS `renderStudioHtml` (probe
values `APPNAME_&<>"'X` / `ENTRY_&<>"'X` classify every occurrence into the
three slot kinds — HTML-escaped app name ×3, HTML-escaped entry file ×5,
`jsStringLiteral` entry ×1 — with the `NOVA_THEME_PRESETS` array and the
`PERFORMANCE_LIMITS` constants baked in), and `compose_studio_page` splices the
live values and injects the capability script after `<head>`. Serve answers
`/__nova_studio` + `/studio` with the STUDIO_CSP headers (`X-Frame-Options
SAMEORIGIN`, `Referrer-Policy`, `Cache-Control: no-cache`) and the page is
byte-identical to `renderStudioHtml("Nova App", "App.nv")`. F-31 capability
gating: `--studio-gate` issues base64 32-byte tokens (splitmix64 seeded from
the clock + pid) with a 12h sliding TTL, `--gate-reads` extends the gate to
every API read; the token arrives via `x-nova-capability` (or `?capability=`
for GETs), refusals are the TS 401 shape, and the studio page embeds
`window.__NOVA_CAPABILITY__`. The API surface gains the CORS preflight (204 +
`GET, POST, OPTIONS`), `GET/POST /__nova_api/source` (basename-sanitized
`?component=`, TS `computeTextHash` two-pass FNV-1a, parse-verified writes with
`mine`/`theirs`/`merged` resolution semantics), `GET/POST /__nova_api/routes`
(boilerplate page creation, `assertPathInside` canonicalization, manifest
`routes` updates) and the TS 404 for unknown endpoints. Preview responses now
carry the PREVIEW_CSP (studio CSP without `frame-src`). Serve flags grow
`--name`, `--state/--contract/--realtime/--loads <file.json>`, and the app name
resolves through `--name` → manifest `name` → parsed component name → entry
basename.

**Slice 5d (the document journal) ships the visual-edit engine:** `src/document.rs`
is the `ProjectDocument` port — the five operations (`set-property`,
`set-style`, `insert-node`, `remove-node`, `move-node`) applied atomically
against the kernel's owned `ElementNode` tree with the exact TS error strings,
an undo/redo journal kept as inverse-capable `DocOp`s (the TS decorated-op
semantics: validation against the CURRENT document before each pop, remove-node
undo splices positionally while its redo requires the re-inserted node present,
a new apply clears the redo stack, and the 50-entry shift limit). Serve grows
`POST /__nova_api/operation|undo|redo` behind the capability gate: the handlers
coerce the TS request aliases (`set_attribute`/`set_style`/`insert_child`/
`remove_child`/`move_node`, `node||child`, `newIndex||index||0`), freshly
generated node ids (`node-<ts36>-<rand36>`, text children become `text` catalog
nodes), refuse unknown op types up front (documented divergence: TS's silent
switch miss), map failed ops to the `NOVA-SYNC-4004` sync diagnostic
(`diag-sync-...` shape with `origin: nova-source-sync`), and persist the
canonical `print_nova_component` reprint to the entry file on every successful
mutation (the TS `persistProjectFile` + `notifyUpdate` flow; undo/redo broadcast
only when something changed). The gate: `tests/kernel_serve.test.ts` "document
operations drive the TS undo journal" (5 socket tests: set-property + TS-print
byte parity, undo/redo cycle with exhausted-stack no-ops, insert/remove chain,
SYNC-4004 refusal leaving the file untouched, malformed/unknown bodies).

Slice 6a (the Studio medium endpoints, commit 74e0fd6): serve answers the
Studio boot surfaces behind no capability gate (matching TS) - 
`GET /__nova_api/project` (the snapshot: appName/entryFile/entryComponentName,
the `.nv` project-page scan filtered to `/^[A-Z][A-Za-z0-9_]*$/` basenames,
the document-tree state off the journal slot, manifest theme/preset/tokens/fonts
defaults), `GET/POST /__nova_api/state` (the current prop/state survey and the
`api_mutation` single-variable setValue flow: locate by name (404 with the
exact TS error string on miss), coerce `initialValue` through the TS
`String(value)` semantics, persist the canonical reprint and broadcast reload),
`GET/POST /__nova_api/motion` (motion.rs is the full `@nova/motion`
`validateMotion` port - the exact diagnostic ids (`NOVA-MOT-1001..1004`,
`NOVA-PERF-9002`), triggers/fill/direction whitelists, duration percent +
`expensive_property` compositing checks, keyframe normalization, and the
normalized-document semantics of dropping error-flagged animations; POST
validates then assigns `motion` into `nova.project.json` (pretty-persisted,
order-preserving) and broadcasts reload - the only one of the four that lives
behind the capability gate, as TS), and `GET /__nova_api/fonts` (fonts.rs is
the whole 173-family catalog with weights/styles plus the manifest
`settings.fonts` installed flags). The gate: "the kernel Studio medium
endpoints mirror the TS Studio" (8 socket tests: project snapshot vs parse
ids, state survey, api_mutation + TS parity print revert, 404/400 refusals,
default motion doc, valid motion persist/mani-fest round trip, invalid motion
diagnostics shape, font catalog with installed flags). Next: big Studio
endpoints (snippets/assets/export), then terminal/assets-SSE/media/plugins.
Slice 6b (Studio snippets + assets, commit 0e3c039): snippets.rs carries the
TS `STUDIO_COMPONENT_LIBRARY` byte-copied (eight draggable sections, the
`libraryCategoryOf` regex buckets) - `GET /__nova_api/snippets` returns the
index with byte sizes, `POST /__nova_api/snippet` parses the picked source
through the bare auto-entry (500 with "Snippet is malformed (library bug)"
when it fails to parse) and regenerates collision-free ids
(`lib-<stamp36>-<n>-<tag>`, 404 with "Unknown library snippet" on a miss).
assets.rs is the `@nova/assets` AST-01 port: kind buckets by extension,
`sanitizeFileName` with the Windows reserved-name guard, sha256 content
hashes (the new `sha2` dependency), the conservative reference scan (a
source references an asset by its path or base name), duplicate detection by
hash, `importAsset`'s dedupe-with-suffix storage, and `removeAsset`'s
referenced-file guard. Serve grows `GET /__nova_api/snippets|assets` (no
capability gate, matching TS) and `POST /__nova_api/snippet|assets/import|
assets/remove` (import/remove behind the gate; 409 with `referencedBy` on a
referenced file, 404 elsewhere, 413 above the 64 MB upload limit). The gate:
"the kernel Studio snippets and assets mirror the TS backend" (5 socket
tests: the library index byte-equal to the TS catalog, fresh-id snippet
nodes across two picks + 404, the asset index with usage/duplicates/kinds,
dedupe/subdir import + refusals, and the remove guards including force).

Slice 6c (the export pipeline, commit this gate): export.rs ports
`minifyHtml`/`stripJsComments` (the pre/textarea shield, style + script body
collapse, comment removal and the whitespace collapse with the token
restore), the `optimizeAssets` hash-copy pass (`base.<8-hex>.<ext>` names
with the TS split/join replacement semantics), and the F-08 build kill pair:
`nova.manifest.json` write/read/prune with `buildFileKindOf` +
`NOVA_GENERATED_ARTIFACT_RE`. The ungated `POST /__nova_api/export` renders
the entry through the full document shell, inlines the non-split route
templates plus the `window.__nova_routes` registry before the first body
close, copies referenced assets with content hashes, writes `index.html`
atomically (tmp-rename), prunes the previous build's stale generated files
and re-records the manifest. The TS API-03 shape holds: a missing project
manifest answers 200 with `success: false`; an escaping `outDir` is refused
with 400. The `memory` block reports the kernel's documented flat
`rssMB: "0.00"` (no Node RSS probe); the island bundling, image ladder,
split fragments and ISR cache stay TS-only. main.rs also joins the boot
parity: `manifest.routes` loads into the route table so routes GET/preview
see the manifest exactly like TS. "the kernel export endpoint mirrors the
TS export pipeline" (4 socket tests: the minified artifact with hashed
assets + build manifest, the stale-prune/`minify:false` replay, the
missing-manifest `success: false`, and the outDir escape refusal).
