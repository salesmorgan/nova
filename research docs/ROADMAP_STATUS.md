# Nova Platform — Roadmap Status & Build Tracker

> **Purpose:** Single source of truth for how the current implementation maps to the
> product vision in `research docs/`, what is already built, and exactly what remains.
> Written to be **easy to work from**: every gap has a stable ID, priority, scope,
> dependencies, a Definition of Done, and the files you will touch.
>
> **Owner:** Platform lead (rotate per area).  
> **Review cadence:** update the Status column and the Change Log whenever a gap closes.  
> **Rule of truth:** if this document and the code disagree, the code wins — then fix this document.

---

## 0. How to use this document

1. Pick a row from the **Gap Register** (Section 5) that is `TODO` and whose dependencies are `DONE`.
2. Read its **Done when** column — that is the acceptance test, not the implementation.
3. Follow the **Work workflow** (Section 9) and pass the **Verification gates** before marking `DONE`.
4. Update the row status and append a line to the **Change Log** (Section 12).

Status vocabulary: `DONE` · `PARTIAL` · `TODO` · `BLOCKED` · `DEFERRED`.  
Priority: `P0` (unblocks everything) · `P1` (required for first usable release) · `P2` (next release) · `P3` (advanced/later).  
Size: `S` (<1 day) · `M` (1–3 days) · `L` (1–2 weeks) · `XL` (>2 weeks).

---

## 1. Sources of truth (research docs)

| File | What it defines |
|---|---|
| `research docs/Unified_Visual_Web_Development_Platform_Blueprint.pdf` | Full product vision: 4 pillars (Visual, Motion, Media, Intelligence), 9-layer stack, 7-stage roadmap, MVP list |
| `research docs/Complete_Architecture_for_Your_Own_Technology_Stack.pdf` | Target repo structure, layered architecture, performance/latency budgets, resource policy, build order |
| `research docs/Roadmap_Build_Technology_Platform_Developer_Tool.pdf` | 5 "easy-to" goals, 7-phase implementation roadmap, performance release gates |
| `research docs/its requirement.txt` | Low-memory-first architecture rules (6 rules) + hardware tiers |
| `research docs/security.txt` | Security layers, never-trust-a-project rule, required security docs |
| `research docs/nova_diagnostics_design.md` | Canonical diagnostic contract, stable code catalog, fix/recovery protocol, testing gates |
| `docs/NOVA_SYNTAX_SPEC.md` | Current canonical language grammar (v0.1.0) |
| `docs/PERFORMANCE_BUDGET.md` | Adopted memory/CPU/latency policy (limits sourced from `@nova/core` `PERFORMANCE_LIMITS`) |
| `docs/FEATURE_PLAN.md` | Full feature inventory: built vs partial vs not-started, and **how each unfinished feature will be built / used / what plugs into it** |
| `PROJECT.md` | Audit/defect remediation record (M1–M5, all COMPLETED) |
| `ORIGINAL_REQUEST.md` | The audit request that produced the current hardening work |

---

## 2. Executive verdict

**Yes — the repo is on the intended path, and it is on the *hardest* part first.**

The four documents agree that the foundational bet is: **one shared project model with
reliable visual ↔ source synchronization**, with a small declarative language, a fast
incremental preview, and a stable diagnostics contract. That foundation is built and hardened.

What exists today = **Stages 1–3 (foundation, language + preview, visual editor + source sync)**,
plus pieces of Stage 7 (production build/export).  
What does not exist yet = **the heavy pillars**: Motion authoring (B), Media (C), AI (D),
plus packaging (Tauri/WebView2), SDK/plugins, deployment, and the incremental/worker runtime.

No course correction is needed. The remaining work is **breadth, not direction**.

---

## 3. Current inventory (what is actually built)

### 3.1 Packages

| Package | Lines (src) | Responsibility | Status |
|---|---:|---|---|
| `@nova/core` | 1063 | `CancellationToken`, `BoundedTaskQueue`, `CoalescingTaskQueue`, `BoundedLRUCache`, `PERFORMANCE_LIMITS` (single source of truth for memory budgets), **`WorkerPool`** (bounded `worker_threads` pool: queue cap, per-job cancel/timeout, worker recycle) | DONE |
| `@nova/diagnostics` | 889 | Canonical diagnostic types + stable `NOVA-*` code catalog (incl. ARIA/a11y + motion `NOVA-MOT-*` codes) + formatting/fingerprint/compare | Contract DONE, producers PARTIAL |
| `@nova/language` | 2193 | Tokenizer (+ region-incremental `incrementalTokenize`), recursive-descent parser, AST serializer (`printNovaComponent`, `printNovaElement`; empty style overrides omitted), `unescapeNovaString`/`escapeNovaString`, shared `NOVA_ELEMENT_CATALOG` element catalog, `ARIA_ATTRIBUTES`/`ARIA_ROLES` + `collectAccessibilityDiagnostics` | DONE for supported grammar |
| `@nova/project-model` | 2418 | `nova.project.json` schema+validation (incl. `motion`), `ElementNode` document model, atomic operations, undo/redo, `ProjectGraph`, component dependency extraction, **custom component SDK** (`component-sdk.ts`: `defineComponent`/`createComponentRegistry`/`validateInstantiation`, prop defaults + slots via `resolve()`/`ComponentResolution`/`data-nova-slot`) | DONE |
| `@nova/motion` | 671 | Motion engine: `MotionDocument`/`AnimationDef`/`Keyframe` model + `validateMotion` (`NOVA-MOT-1001..1004`, `NOVA-PERF-9002`), `compileMotionToCss`, `compileMotionToWaapi`, `compileMotionRuntime` (click/scroll via `IntersectionObserver`), reduced-motion guard | DONE |
| `@nova/web-engine` | 10410 | `WebCompiler` (HTML/CSS/JS + sanitizers, ARIA `aria_*`→`aria-*` attribute mapping, static-subtree fragment cache, responsive `@media` breakpoint compilation, motion `data-nv-anim` + `@keyframes`/runtime injection, two-way `data-nova-model` binding), `DevServer` + REST API (incl. `/__nova_api/motion`, `/__nova_api/assets` + `/assets/import|remove`, `/__nova_api/media/extract-frame\|trim\|crop\|convert`, static `GET /assets/*`) + Studio UI (full inspector + breakpoint authoring + overflow detection + motion timeline + **media context menu & trim/crop/convert dialog** + **project asset panel**) + canvas bridge (incl. `contextmenu` forwarding) + SSE reload + conflict-safe source sync (`merge.ts`), `ProjectPipeline` (incl. accessibility analysis + motion validation + incremental parse/render caches), **media pipeline** (`media.ts`: `extractFrameToAsset`, `processMediaToAsset`) | DONE (initial), incremental PARTIAL |
| `@nova/media` | 831 | **MediaEngine** (MED-01/02 Phase A): one governor (shared concurrency + in-flight byte budget), content-hash `MediaCache`, cancellable, pluggable `JobBackend`: `WorkerJobBackend` (worker_threads via `@nova/core` `WorkerPool`; codec-free raw-RGBA `image.downscale`, `createRawImageEngine`) and `ProcessJobBackend` (arg-array `spawn`, stderr→progress, kill/timeout, `env`) with an FFmpeg planner (`video.poster`/`video.transcode` incl. `-ss`/`-t` trim + `crop`/`scale` filters + lossless `-c copy`, `createFfmpegEngine`). `sharp` codecs + HLS/DASH TODO | DONE (worker + FFmpeg backends) |
| `@nova/assets` | 374 | **Asset manager** (AST-01 Phase A): dependency-free `scanAssets` index (streaming SHA-256 content hash, kind classification, conservative `.nv` reference tracking → `used`/`referencedBy`), `findUnusedAssets`/`findDuplicates`, dedupe-by-content `importAsset` (atomic write, name-suffix on clash, path-traversal-safe), `removeAsset` (refuses referenced unless `force`), `resolveAssetPath`/`assertInsideRoot` guards | DONE |
| `@nova/cli` | 1610 | `init`, `check` (+`--watch`, CI exit codes), `doctor`, `diagnostics`, `explain`, `fix`, `assets` (list/`--unused`/`--duplicates`/`import`/`remove`/`--json`), `build`, `export`, `dev`, `version`, `help` | DONE |

### 3.2 Language surface (`docs/NOVA_SYNTAX_SPEC.md`)

- **Declarations:** `component Name(props?) { state x = literal render { ... } }`
- **Keywords:** `component render state view text button image if else for in`
- **Elements:** `view`→`<div>`, `text`→`<p>`, `button`→`<button>`, `image`→`<img>`
- **Directives:** `if (cond) { } else { }`, `for (item in collection)`
- **Interpolation:** `{var}` → `data-nova-bind` + `data-nova-tmpl`
- **Actions:** `onClick: "count++"` → `data-nova-action` (no inline JS execution)
- **Expressions:** `()`, `&&`, `||`, `!`, `==`, `!=`, `>=`, `<=`, `<`, `>`, dotted paths `a.b`
- **Custom components:** capitalized tags expand via resolver with depth guard; SDK-authored components (`defineComponent`) lower deterministically to `ElementNode` and register into `ProjectGraph` (`nova:sdk/<Name>`)

### 3.3 Project format

```jsonc
// nova.project.json  (schemaVersion 1)
{
  "name": "my-site",
  "version": "0.1.0",
  "schemaVersion": 1,
  "entry": "src/index.nv",
  "routes": { "/": "src/index.nv", "/about": "src/about.nv" },
  "settings": {
    "theme": "system",
    "themeTokens": { "primaryColor": "...", "animation": { "type": "liquid-mesh", "speed": 10 } },
    "targetBrowsers": ["chrome"],
    "mediaOptimization": true
  }
}
```

### 3.4 DevServer REST API (`/__nova_api/*`)

| Route | Methods | Purpose |
|---|---|---|
| `/__nova_studio`, `/studio` | GET | Visual Studio UI |
| `/__nova_live` | GET | SSE hot-reload stream |
| `/__nova_api/status`, `/__nova_status` | GET | Status + memory metrics |
| `/__nova_api/project` | GET | Document snapshot |
| `/__nova_api/operation` | POST | `set_property`/`set_style`/`insert_node`/`remove_node`/`move_node` |
| `/__nova_api/undo`, `/__nova_api/redo` | POST | History |
| `/__nova_api/theme` | POST | Theme tokens + animation |
| `/__nova_api/source` | GET/POST | Read (with content hash) / conflict-safe atomic-write a source file (`409` + `resolution`) |
| `/__nova_api/state` | GET/POST | Component state read/mutate |
| `/__nova_api/routes` | GET/POST | Multi-page routing |
| `/__nova_api/export` | POST | Static production export |
| `/__nova_api/assets` | GET | Asset index (`scanAssets` over project `assets/`: hash, kind, `used`/`referencedBy`) |
| `/__nova_api/assets/import` | POST | Base64 upload → `importAsset` (dedupe, ≤64 MB); `{ name, dataBase64, subdir? }` |
| `/__nova_api/assets/remove` | POST | `removeAsset`; `409` + `referencedBy` when referenced (unless `force`) |
| `/__nova_api/media/extract-frame` | POST | Paused-pixel → image asset in `assets/media/` (`video.poster`) |
| `/__nova_api/media/trim`, `/crop`, `/convert` | POST | `video.transcode` jobs → `assets/media/<stem>-{trim\|repack\|crop\|converted}.{mp4\|webm}` (`-ss`/`-t`, `crop`/`scale`, `copy` → `-c copy`) |
| `/assets/*` | GET | Serve project `assets/**` static files (MIME-mapped, path-confined) |

Security already implemented: loopback-only bind by default, Host allow-list, path confinement
(`assertPathInside`), URL/attribute/CSS sanitizers, CORS, `postMessage` origin checks,
`data:image/svg*` blocking, last-known-good preview.

### 3.5 Diagnostics code catalog

- **Declared:** all of `NOVA-LANG-1xxx/2xxx`, `NOVA-PROJ-3xxx`, `NOVA-SYNC-4xxx`, `NOVA-BUILD-5xxx`,
  `NOVA-RUN-6xxx`, `NOVA-MEDIA-7xxx`, `NOVA-EXT-8xxx`, `NOVA-PERF-9xxx`, `NOVA-SYS-99xx`.
- **Actually emitted today:** `LANG_*` (syntax/nesting/property), `PROJ_*` (format/config/identity),
  `BUILD_DEPENDENCY_ERROR`, `PERF_BUDGET_EXCEEDED`, `RUN_EXCEPTION`, `SYS_JOURNAL_FAILED`.
- **Declared but with no producer yet:** `SYNC_*`, `EXT_*`, `MEDIA_*`, most of `SYS_*`, `RUN_*` resource-load.

### 3.6 Quality & performance (measured this cycle)

- Tests: **649 passed** across 34 suites (unit + 4 adversarial/fuzz suites + regression + diagnostics/CLI + doctor/check + security + recovery journal + hot reload + quick fixes + source-conflict + element catalog + rendered-script validity [preview/export **+ Studio shell + bridge**] + accessibility + language shorthand + incremental render + incremental parse + inspector controls + responsive breakpoints + component SDK + `WorkerPool` + media engine + media process [FFmpeg] + media pipeline/API + assets + assets CLI + **language server (LSP)** + **VS Code extension protocol**). 
- `pnpm run typecheck` clean (6 packages + `tests/`), `pnpm -r build` clean.
- Benchmark (`node --expose-gc --max-old-space-size=128 benchmarks/run.js`):

| Workload (large tree = 1499 nodes / 40 KB) | Before | Now |
|---|---:|---:|
| Model init (`ProjectDocument`) | 2.03 ms | **0.29 ms** |
| HTML render (`compileToHtml`) | 0.81 ms | **0.48 ms** |
| Parse (tokenize + parse) | 0.91 ms | **0.64 ms** |
| DevServer RSS | ~90 MB | **~90 MB** (< 100 MB budget) |
| 50 Studio API ops | ~81 ms | ~86 ms (~1.7 ms/op, HTTP-bound) |

### 3.7 Editor integration

- **Language server (`nova lsp`, GAP-LSP-01 / GAP-DIAG-03):** zero-dependency stdio JSON-RPC LSP 3.17 subset in `packages/cli/src/lsp.ts` (no `vscode-languageserver`). Capabilities: full/incremental text sync, `publishDiagnostics`, `codeAction` (quick fixes), `hover`, `completion`, `definition`. Reuses `@nova/language` (`Tokenizer`/`Parser`/`collectAccessibilityDiagnostics`) and `@nova/diagnostics` (codes + fix `TextEdit`s); LSP positions are 0-based UTF-16. Started with `nova lsp [--stdio]`. Transport is abstracted (`StreamTransport` for stdio, `MemoryTransport` for tests).
- `editors/vscode/`: real extension — TextMate grammar (matches the current block syntax + element catalog), language-configuration, icons, **icon theme**, and a **Node client** (`src/protocol.ts` dependency-free framing/`LspClient` + `src/extension.ts` wiring) that spawns `nova lsp` and maps diagnostics/quick-fixes/hover/completion/definition into VS Code. `activationEvents: onLanguage:nova`, `extensionKind: workspace`, config `nova.lsp.{enabled,command,args}`. Packaged `.vsix` includes the compiled `out/*.js`.
  - **Studio in VS Code:** commands `Nova: Open Studio` (`nova.openStudio`) and `Nova: Start Dev Server` (`nova.startDevServer`). `Open Studio` embeds the running DevServer's `/__nova_studio` via VS Code's built-in Simple Browser (falling back to the external browser) — the DevServer sends **no `X-Frame-Options`/`frame-ancestors`** and permits loopback Host/Origin, so the full Studio is editable from inside VS Code. `Start Dev Server` runs `nova dev <nova.dev.port>` in an integrated terminal. Config: `nova.dev.port`, `nova.dev.command`, `nova.studio.url`.
  - **Verified:** server (unit + real stdio handshake) and the client protocol (framing, request/response, notifications, and live client↔server interop). **Not verified:** the extension running inside a real VS Code host (no host available here) — `extension.ts` is compile-checked only.

---

## 4. Alignment matrix (vision → status)

| # | Vision item (source) | Status | Evidence / gap |
|---|---|---|---|
| A1 | One installer + one CLI | PARTIAL | CLI exists; **no desktop installer** → `GAP-PKG-01` |
| A2 | Starter template runs immediately | DONE | `nova init` scaffold + sample |
| A3 | Small declarative language | DONE | `@nova/language` |
| A4 | Visual editor + source editor, one model | **DONE** | Studio source editor + `/__nova_api/source` with content-hash sync and three-way conflict UI (`GAP-EDT-03`) |
| A5 | Incremental preview (update only what changed) | **DONE** | Revision cache + static-subtree fragment cache (`GAP-PERF-01`) + region-incremental tokenize (`GAP-PERF-02`) |
| A6 | Stable IDs + atomic reversible ops | DONE | `ProjectDocument`, operations, undo/redo |
| A7 | Friendly diagnostics + quick fixes | **DONE** | Contract + catalog + apply/verify/undo fix engine (`GAP-DIAG-02`); built-in safe/review fixes + `nova fix` |
| A8 | Extension/package system | TODO | no package manager/plugin API → `GAP-EXT-01` |
| B1 | Motion engine (keyframes/timeline/triggers) | TODO | only fixed theme presets → `GAP-MOT-01` |
| C1 | Image processing | TODO | `GAP-MED-01` |
| C2 | Video processing/transcode | TODO | `GAP-MED-02` |
| C3 | Background removal | TODO | `GAP-MED-03` |
| C4 | Asset manager | TODO | `GAP-AST-01` |
| D1 | AI-assisted editing (structured ops) | TODO | `GAP-AI-01` |
| D2 | Text-to-video integration | TODO | `GAP-AI-02` |
| S1 | Security foundation docs | DONE | `docs/security/threat-model.md` + `security-baseline.md` (attack scenarios, boundaries, implemented-vs-required matrix, test plan) |
| S2 | Runtime security safeguards | DONE | loopback/host/path/sanitizer checks |
| P1 | Performance policy + harness | DONE | `docs/PERFORMANCE_BUDGET.md`, `benchmarks/run.js` |
| P2 | Worker isolation / resource manager | PARTIAL | `WorkerPool` shipped; DevServer wiring next → `GAP-RT-01` |
| P3 | Graceful degradation under low memory | TODO | `GAP-RT-02` |
| D3 | Deployment/publish workflows | TODO | `export` only → `GAP-DEP-01` |
| T1 | Tests as release gate | DONE | 505 tests + typecheck + build + benchmark |
| T2 | LSP + JSON/SARIF output | **DONE** | `nova diagnostics --format=json\|sarif` + `nova explain` shipped; **LSP adapter shipped** (`nova lsp` + VS Code extension, `GAP-LSP-01`) |

---

## 5. Gap Register

> Each row is a work item. “Done when” is the acceptance test.

### 5.1 Diagnostics & CLI (P1 — close the contract)

| ID | Gap | Status | Priority | Size | Depends on | Done when | Key files |
|---|---|---|---|---|---|---|---|
| GAP-DIAG-01 | CLI `nova explain <CODE>` | **DONE** | P1 | S | — | Prints title, meaning, recovery, docs link for any catalog code; unknown code exits 2 | `packages/cli/src/bin.ts`, `diagnostics` |
| GAP-DIAG-02 | Quick-fix engine (apply/verify/undo) | **DONE** | P1 | L | GAP-DIAG-01 | `applyCodeAction` (version/hash checks, bounds + overlap detection, byte-exact inverse via `applyUndoEdits`), `computeTextHash` in `@nova/diagnostics`; safe/review fix producers in `@nova/language` (unterminated string → insert matching quote; raw `style` → structured `style_*` + open-help); project-level atomic `applyFix`/`undoFix` in `@nova/web-engine` (journaled); `nova fix` CLI (dry-run/`--apply`/`--include-review`/`--code`/`--json`); `tests/quickfix.test.ts` (+17) covers apply/verify/undo + stale/overlap/out-of-bounds rejection | `diagnostics`, `language`, `web-engine`, `cli` |
| GAP-DIAG-03 | Machine outputs `--format=json\|sarif` | **DONE** | P1 | M | — | `nova diagnostics --format=json` has `schemaVersion`; SARIF 2.1.0 maps rule IDs/severity/locations/fixes | `packages/cli`, `diagnostics` |
| GAP-DIAG-04 | `nova doctor` | **DONE** | P2 | S | — | `doctorProject` inspects Node version (>=18), project dir permissions, manifest validity, entry file, `.nova/` cache dir, and diagnostics; text + versioned `--json` output; exit 0/1/2/3 | `packages/cli` |
| GAP-DIAG-05 | `nova check --watch` + CI exit codes | **DONE** | P2 | M | GAP-DIAG-03 | `checkProjectResult` returns design §10 exit codes (`0`/`1`/`3`) with `--strict/--ci`, `--max-warnings`, `--quiet`; `watchProject` re-checks on debounced `.nv`/`.json` changes; `nova check --watch` runs until Ctrl+C; +12 tests | `packages/cli` |
| GAP-DIAG-06 | `nova.toml` suppressions | **DONE** (severity overrides, path + expiry scoping, fatal codes never silenced, expired ones resurface as NOVA-PROJ-3005) | P3 | M | GAP-DIAG-03 | Rule severities overridable; fatal integrity/security codes cannot be suppressed; expired suppressions surface as diagnostics | `diagnostics`, `cli` |
| GAP-DIAG-07 | Emit SYNC/EXT/MEDIA/SYS codes from real producers | **DONE** (14 codes wired to real producers, 2 marked `reserved`, guard test fails if a code has neither) | P2 | M | area features | Codes emitted by the subsystem that owns them; no ad-hoc strings | respective packages |
| GAP-LSP-01 | LSP adapter + VS Code extension (FEATURE_PLAN §2.2, formerly mislabeled `GAP-DIAG-03`) | **DONE** | P1 | M | GAP-DIAG-03 | `nova lsp` speaks LSP 3.17 over stdio (`initialize`/`didOpen`/`didChange`/`didSave`/`didClose`, `publishDiagnostics`, `codeAction`, `hover`, `completion`, `definition`), zero external deps, reusing `@nova/language` + `@nova/diagnostics`; `editors/vscode` is a real Node extension (grammar + dependency-free client) packaged in the `.vsix`; +18 tests | `packages/cli/src/lsp.ts`, `packages/cli/src/bin.ts`, `editors/vscode/` |

### 5.2 Runtime & incremental engine (P1 — the biggest smoothness lever)

> **Measured edit→preview breakdown** (`benchmarks/edit_preview_latency.js`, this cycle, p50):
> Small 15 nodes = 8.1 ms · Medium 149 = 9.7 ms · Large 1499 = 27.8 ms round trip.
> On the large project, **render is ~1.5% of the round trip**; the serializer (`printNovaComponent`)
> was the dominant cost (fixed below), and HTTP/op overhead ~84%. **This reprioritizes the rows below:**
> incremental render targets ~0.4 ms and incremental parse is already largely covered by the
> content-hash `parseCache` — prioritize client-side hot update + IO/HTTP overhead instead.

| ID | Gap | Status | Priority | Size | Depends on | Done when | Key files |
|---|---|---|---|---|---|---|---|
| GAP-PERF-01 | True incremental render | **DONE** | P3* | L | — | Static-subtree fragment cache in `WebCompiler`: `renderNode`/`renderNodeAsync` key fully-static subtrees by a structural `staticSignature` and reuse the cached HTML fragment (cache + hit/miss stats are per-`ProjectPipeline`, invalidated on project reset, preserved on incremental edits); `tests/perf_incremental_render.test.ts` (+7) proves byte-identical cold vs cached output (incl. bridge IDs), no stale interpolation/style fragments, and randomized 30-tree equivalence. Measured p95 edit→preview already < 100 ms by ~100× | `web-engine` |
| GAP-PERF-02 | Incremental parse | **DONE** | P3* | XL | GAP-PERF-01 | `incrementalTokenize` in `@nova/language` reuses the token stream's longest safe prefix (cut at a token start within the identical prefix) and retokenizes only the tail; the `ProjectPipeline` parse cache feeds it previous source+tokens on a content-hash change. Correct by construction for unterminated strings / `\`-newline continuations (no string-state modeling) and falls back to full on any unsafe boundary. `tests/perf_incremental_parse.test.ts` (+6) covers insert/delete/multiline/string edits, offset-preserving parse equivalence, and a 400-edit random chain | `language`, `web-engine` |
| GAP-RT-01 | Worker isolation + job scheduler | PARTIAL (Phase A `WorkerPool`; Phase B analysis worker; Phase C pipeline in a child process) | P2 | XL | — | Parsing/builds/media run off the UI thread with bounded concurrency, cancellation, progress | `core`, new `runtime` |
| GAP-RT-02 | Graceful degradation | **DONE** (governor + cache trimming + worker release + critical->reduced de-escalation; preview suspension TODO) | P2 | M | GAP-RT-01 | Under low memory: shrink caches, drop to 1 worker, pause indexing, never compromise source/diagnostics | `core`, `web-engine` |
| GAP-RT-03 | Recovery journal / crash-safe writes | DONE | P1 | M | — | Atomic writes everywhere; unfinished transaction detected on restart; failed save preserves buffer | `cli`, `web-engine` |

### 5.3 Language & editor breadth (P2)

| ID | Gap | Status | Priority | Size | Depends on | Done when | Key files |
|---|---|---|---|---|---|---|---|
| GAP-LANG-01 | Expand element catalog | **DONE** | P2 | M | — | Shared `NOVA_ELEMENT_CATALOG` in `@nova/language` (single source of truth) maps 30 built-ins (`view/container/card/grid`, `section/nav/header/footer/main/aside/article`, `text/heading/link`, `button/label/input/textarea/select/option/form`, `list/item`, `image/video/audio/svg`, `table/row/cell`) to HTML5 targets + void flags; parser recognizes them, serializer round-trips, renderer maps them (unknown → `<div>`, never unsafe tags), Studio palette + `createElementNode` defaults extended. `tests/lang_catalog.test.ts` (11) | `language`, `web-engine` |
| GAP-LANG-02 | `page`/`section`/shorthand sugar | **DONE** | P2 | M | GAP-LANG-01 | Top-level `page { ... }` sugar parses to the exact AST of `component Page { render { ... } }` (same single root element or `if`/`for` root); positional content shorthand `text "Hi"` / `text("Hi")` → `content:` and `button "Save"` → `label:` on content-bearing elements (`text`/`heading`/`label`/`option`/`item`/`cell`/`link`/`button`), rejected elsewhere with `NOVA-LANG` error and on duplicates; `POSITIONAL_CONTENT_ATTR` map added; serializer normalizes sugar to canonical `component Page { render { ... } }`; spec 1.1 added; `tests/lang_shorthand.test.ts` (13) | `language`, `docs/NOVA_SYNTAX_SPEC.md` |
| GAP-LANG-03 | Accessibility attribute model | **DONE** | P2 | S | GAP-LANG-01 | `aria_*`/`data_*` mapped to `aria-*`/`data-*` and emitted (no silent drop), `role` passed through; WAI-ARIA attribute/role sets validated; `NOVA-LANG-2005` (invalid ARIA) and `NOVA-LANG-2006` (missing accessible name for `button`/`link`/`image alt`) warnings surface through `nova check` via `collectAccessibilityDiagnostics`; `tests/lang_a11y.test.ts` (9) | `language`, `diagnostics`, `web-engine` |
| GAP-EDT-01 | Inspector controls (layout, spacing, typography, borders, responsive) | **DONE** | P2 | L | GAP-PERF-01 | Studio inspector exposes full control groups — Layout/Display (display, direction, justify, align, wrap, gap, position, overflow), Spacing & Sizing (padding, margin, width, height), Appearance (background, color, radius), Typography (font family/weight/size, line-height, letter-spacing, text-align) and Borders (width, style, color, box-shadow) — every control calls `updateStyle` → `set_style` op → `style_*` in source (round-trips, re-parses). `tests/edt01_inspector.test.ts` (2) asserts control coverage + API persistence | `web-engine` (Studio) |
| GAP-EDT-02 | Responsive breakpoints authoring | **DONE** | P2 | M | GAP-EDT-01 | Per-breakpoint styles stored as `style_<bp>_<prop>` keys (no grammar change; generic `styles` map + existing `set_style` op), compiled by `WebCompiler` into `data-nv-r` selector + `@media` rules (mobile-first: xs `max-width:639px`, sm/md/lg/xl/2xl `min-width`), with base styles routed into the stylesheet (never cached so rules are always emitted). Studio inspector gains a breakpoint selector (`setEditBreakpoint`) so every style edit targets the active breakpoint, and preview change drives the iframe viewport so media queries fire; `detectPreviewOverflow` flags viewport overflow. `splitResponsiveStyleKey`/`RESPONSIVE_BREAKPOINTS` exported; empty override omitted from source. `tests/edt02_responsive.test.ts` (7) | `web-engine`, `language` |
| GAP-EDT-03 | In-app source editor + diff/conflict UI | **DONE** | P2 | L | — | Conflict-safe saves: `GET /__nova_api/source` returns a content hash; `POST` compares disk vs last-agreed base → clean save, adopt-disk (fast-forward), `synced`, or `409` with `{base,ours,theirs,merge}` payload + `resolution: mine\|theirs\|merged`; `threeWayMerge`/`classifyEdit`/`diffLines` in `web-engine/src/merge.ts`; Studio conflict panel (base/editor/disk + Keep Mine / Use Disk / Use Merged). `tests/edt03_conflict.test.ts` (17) | `web-engine` |

### 5.4 Motion engine (P2 — Pillar B)

| ID | Gap | Status | Priority | Size | Depends on | Done when | Key files |
|---|---|---|---|---|---|---|---|
| GAP-MOT-01 | Native keyframe/timeline model | **DONE** | P2 | XL | GAP-PERF-01 | New `@nova/motion` package: `MotionDocument`/`AnimationDef`/`Keyframe` model in `nova.project.json` (`motion`); `validateMotion` emits `NOVA-MOT-1001..1004`; compiles to CSS `@keyframes` and a WAAPI description; `WebCompiler` maps element `animation` attr → `data-nv-anim` and injects compiled CSS; `ProjectPipeline` validates + warns `NOVA-MOT-1002` on unknown refs. `tests/mot01_motion.test.ts` (17) | new `@nova/motion` |
| GAP-MOT-02 | Timeline editor UI | **DONE** | P2 | L | GAP-MOT-01 | Studio "Motion ▶" tab: animation picker, timing fields (name/duration/delay/easing/trigger/iterations), keyframe cards with offset + property/value editing, playhead scrub preview, enable-on-selection, save. `GET`/`POST /__nova_api/motion` persists `manifest.motion`. `tests/mot01_motion.test.ts` | `web-engine`/`motion` |
| GAP-MOT-03 | Scroll + event triggers | **DONE** | P3 | L | GAP-MOT-01 | Declarative triggers `load`/`hover`/`focus` (CSS) + `click`/`scroll` (runtime via `IntersectionObserver`); `compileMotionRuntime` only emitted when JS triggers exist | `motion`, runtime |
| GAP-MOT-04 | Reduced-motion + perf diagnostics | **DONE** | P2 | S | GAP-MOT-01 | `@media (prefers-reduced-motion: reduce)` disables all Nova animations; `NOVA-PERF-9002` emitted for non-compositor-friendly properties (`isExpensiveMotionProperty`) | `motion`, `diagnostics` |

### 5.5 Assets & media (P2/P3 — Pillar C)

| ID | Gap | Status | Priority | Size | Depends on | Done when | Key files |
|---|---|---|---|---|---|---|---|
| GAP-AST-01 | Asset manager model + reference tracking | DONE (Phase A; Studio asset panel + drag-drop import + `nova assets` CLI; `nova check --watch` runs on chokidar) | P2 | L | — | Assets catalogued, referenced, unused-detected; safe-remove warnings | `@nova/assets`, `@nova/cli`, `@nova/web-engine` |
| GAP-MED-01 | Image pipeline (resize/crop/compress/convert, responsive variants) | DONE (MediaEngine + sharp worker; AVIF/WebP/JPEG/PNG ladder with retina variants, LQIP + dominant colour; `nova media ladder`; `nova build/export --optimize-assets` writes the `<picture>`; the Studio preview shows the blur-up placeholder) | P2 | L | GAP-AST-01, GAP-RT-01 | JPEG/PNG/WebP/AVIF in/out; originals preserved; job-based, cancellable | `@nova/media` |
| GAP-MED-02 | Video transcode/trim (FFmpeg, arg-array, worker) | PARTIAL (ProcessJobBackend + poster/transcode planner with `-ss`/`-t` trim, `crop`/`scale`, lossless `-c copy`; `extractFrameToAsset` + `processMediaToAsset` wired to `/__nova_api/media/extract-frame\|trim\|crop\|convert`; Studio right-click menu + trim/crop/convert dialog + asset panel; FFmpeg-guarded planner/endpoint tests; HLS/DASH packaging, sprite sheets TODO) | P3 | XL | GAP-RT-01, GAP-AST-01 | MP4/WebM presets; size limits, timeouts, poster frames | `@nova/media`, `@nova/web-engine` |
| GAP-MED-03 | Background removal (model adapter) | TODO | P3 | XL | GAP-MED-01 | Segmented PNG/WebP; original restorable | new `media` |

### 5.6 Packaging, extensibility, deployment, AI (P2/P3)

| ID | Gap | Status | Priority | Size | Depends on | Done when | Key files |
|---|---|---|---|---|---|---|---|
| GAP-PKG-01 | Desktop shell (Tauri/WebView2) | TODO | P2 | XL | GAP-EDT-03 | Signed installer hosts Studio in OS webview; no bundled second browser | new `apps/desktop` |
| GAP-EXT-01 | Package manager + plugin permission API | TODO | P3 | XL | GAP-PKG-01 | `nova add @scope/pkg`; manifest/versioning; scoped filesystem/network permissions; external dev can publish | new `developer-platform` |
| GAP-DEP-01 | Deployment/publish workflows | TODO | P3 | L | — | Static export + host targets, env-specific config, versioned releases, rollback | `web-engine`, `cli` |
| GAP-AI-01 | AI provider adapter + structured ops | TODO | P3 | XL | GAP-DIAG-02 | Prompt → validated operations → diff → accept/reject/rollback; core works with AI offline | new `ai` |
| GAP-AI-02 | Text-to-video orchestration | TODO | P3 | XL | GAP-MED-02, GAP-AI-01 | Job management, preview, compress, insert as asset | new `ai`, `media` |

### 5.7 Security foundation (P1)

| ID | Gap | Status | Priority | Size | Depends on | Done when | Key files |
|---|---|---|---|---|---|---|---|
| GAP-SEC-01 | `docs/security/threat-model.md` | **DONE** | P1 | S | — | Assets, trust boundaries, untrusted inputs, attack scenarios, mitigations (per `security.txt` §6) | `docs/security/` |
| GAP-SEC-02 | `docs/security/security-baseline.md` | **DONE** | P1 | S | GAP-SEC-01 | Requirements for paths, permissions, secrets, deps, preview isolation, plugins, AI, media, logging | `docs/security/` |
| GAP-SEC-03 | Dependency/secret scanning in dev workflow | **DONE** (`nova security`: secret scan + dependency scan + `pnpm audit`; a finding carries a fingerprint, never the value; a security or dependency finding can only be accepted with a documented reason; CI workflow) | P2 | S | — | CI steps documented with handling policy; no secrets in logs | `.github/`, `packages/cli/src/security.ts` |
| GAP-SEC-04 | Preview isolation model | TODO | P2 | M | GAP-PKG-01 | Preview cannot reach privileged APIs; documented and enforced | `web-engine`, `docs/security` |

---

## 6. Phased build plan (mirrors the roadmap docs)

### Phase 1 — Contract & catalog **→ mostly DONE**
- [x] Canonical diagnostic types + code catalog
- [x] Bounded caches / cancellation / queues
- [x] Project format + document model + atomic ops + undo/redo
- [x] **GAP-DIAG-01, GAP-DIAG-03** `explain` + JSON/SARIF
- [x] **GAP-DIAG-02** quick-fix engine (apply/verify/undo) + `nova fix`
- [x] **GAP-SEC-01, GAP-SEC-02** security foundation docs
- [x] **GAP-RT-03** recovery journal / crash-safe writes

### Phase 2 — Language & preview **→ DONE**
- [x] Tokenizer/parser/serializer, friendly diagnostics, dev server, live reload
- [x] Starter template (`nova init`) runs immediately
- [x] **GAP-LANG-01** expanded element catalog
- [x] **GAP-LANG-03** accessibility attribute model
- [x] **GAP-LANG-02** `page`/`section` shorthand sugar
- [x] **GAP-PERF-01, GAP-PERF-02** incremental render/parse

### Phase 3 — Visual editor & source sync **→ DONE**
- [x] Selection, operations, inspector (basic), source write-back, undo/redo
- [x] Canvas bridge, responsive preview scaffolding, conflict-safe writes
- [x] **GAP-EDT-03** in-app source editor + three-way diff/conflict UI
- [x] **GAP-EDT-01** full inspector controls (layout/spacing/typography/borders)
- [x] **GAP-EDT-02** responsive breakpoints

### Phase 4 — Installable developer platform **→ TODO**
- [ ] **GAP-PKG-01** desktop shell
- [x] **GAP-DIAG-04, GAP-DIAG-05** `doctor`, `check --watch`, CI exit codes

### Phase 5 — Motion & advanced app features **→ in progress**
- [x] **GAP-MOT-01..04** motion engine + timeline + triggers
- [x] Forms + data integration (two-way `model` binding on `input`/`textarea`/`select` via `data-nova-model`; `onSubmit` → `data-nova-submit`; routing already shipped via `manifest.routes` + `/__nova_api/routes`)
- [x] Custom component SDK surface (`@nova/project-model` → `src/component-sdk.ts`): `defineComponent`/`validateComponentSpec`/`createComponentRegistry` (register/get/list/unregister/createResolver/`registerInto(graph)`)/`validateInstantiation`, deterministic `ElementNode` lowering, render-or-template, API versioning (`NOVA-EXT-8003`). Full package manager + plugin permission API remains `GAP-EXT-01` (Phase 8)
- [x] Component SDK **slots + prop defaults**: resolver now receives `ComponentInstantiation` (`{ attributes, children }`) and may return `ElementNode | ComponentResolution` (`{ root, props?, slots? }`); `data-nova-slot="<name>"` marks a slot outlet (default slot = enclosed children, engine-generic so plain resolvers get it too); declared prop `default` merges into the interpolation scope; `ComponentDefinition.resolve(instantiation)` added; backward-compatible (plain `(name) => ElementNode` resolvers unchanged)

### Phase 6 — Media workbench **→ in progress**
- [x] **GAP-AST-01** asset index + reference tracking (`@nova/assets`) with Studio asset panel (list/import/insert/remove), drag-drop upload, REST import/remove, and `nova assets` CLI (watch-mode TODO)
- [x] **GAP-MED-02 (Phase A)** video poster/extract-frame + trim/crop/convert (+ lossless `-c copy`) via FFmpeg process backend, wired to REST + Studio menu/dialog (HLS/DASH TODO)
- [x] **GAP-MED-01 (Phase B)** image ladder — `sharp` worker (AVIF/WebP/JPEG/PNG × widths → ladder + `srcset` + `<picture>`), `image.optimize`, `image.trace` (raster→SVG via `@neplex/vectorizer`), `image.optimize-svg` (SVGO); hash-addressed names / LQIP / 1×2× variants still TODO
- [ ] **GAP-MED-03** background removal

### Phase 7 — AI integration **→ TODO**
- [ ] **GAP-AI-01, GAP-AI-02** provider adapters, structured ops, text-to-video

### Phase 8 — Ecosystem & cloud **→ TODO**
- [ ] **GAP-EXT-01** packages/plugins/permissions
- [ ] **GAP-DEP-01** deployment, optional cloud jobs/collab

---

## 7. Performance budgets vs measured

Policy: `docs/PERFORMANCE_BUDGET.md`. Budgets are **provisional until measured on reference hardware**.

| Metric | Budget | Current | Status |
|---|---|---|---|
| Idle CPU | < 1% | not measured | TODO |
| Idle GPU | ~0% | not measured | TODO |
| Editor idle RAM | 250–350 MB | not measured (packaged app absent) | TODO |
| Editor + preview RAM | 400–600 MB | not measured | TODO |
| Core runtime — DevServer (editor/compiler) process RSS | < 100 MB | ~66 MB | PASS — **~34 MB headroom** (CI gate; measured in an isolated child process) |
| Benchmark harness driver process RSS | < 250 MB (smoke cap) | ~81 MB | PASS (separate process; not a product budget) |
| Keystroke → diagnostic p95 | < 50 ms | not isolated | TODO |
| Edit → preview p95 (medium) | < 200 ms | ~10 ms p50 (HTTP-bound); render < 0.05 ms | PASS |
| Frame rate | 60 FPS | not measured (UI shell absent) | TODO |

---

## 8. Engineering conventions (non-negotiable, from the docs)

- **Own the interfaces; replace the internals.** Standard HTML/CSS/JS output; swap codecs/models behind adapters.
- **One source of truth.** Visual editor, source editor, preview, output share one project model; no silent drift.
- **Update only what changed.** Never full-rebuild for an atomic edit.
- **Zero duplicate state.** Bounded LRU caches; drop obsolete results.
- **Sleep when idle.** OS file events, no polling; cancel stale work; no perpetual loops.
- **Graceful degradation.** Reduce caches/parallelism before touching source safety.
- **Diagnostics are a versioned API.** Stable codes; never infer behavior from message text.
- **Fixes are conservative.** Version/hash-checked, atomic, undoable, tested.
- **Security from the start.** Never trust an opened project; loopback-only preview; no auto-running untrusted scripts.
- **No premature Rust/native/daemon.** Only after profiling justifies it.

---

## 9. Work workflow

**Commands**

```bash
pnpm install
pnpm run typecheck         # 6 packages + tests (tsc --noEmit)
pnpm test                  # 477 tests (vitest)
pnpm -r run build          # compile all packages to dist/
node --expose-gc --max-old-space-size=128 benchmarks/run.js   # perf + <100MB RSS gate
```

**Verification gates (all must pass before `DONE`)**

1. `pnpm run typecheck` — 0 errors.
2. `pnpm test` — 0 failures; **new behavior has a new test** (regression test that fails before the fix).
3. `pnpm -r run build` — clean.
4. `benchmarks/run.js` — RSS < 100 MB, exit 0.
5. For perf work: record before/after p50 & p95; state the workload.
6. For security-touching work: add a threat-model entry and a malicious-input test.

**Adding a new package (when justified)**
- Keep the `@nova/*` naming and pnpm workspace layout.
- Add `type`, `exports`, `files` to `package.json` (see existing packages).
- Add it to root `tsconfig.json` paths if tests need it.
- Add a `typecheck` script so `pnpm -r run typecheck` covers it.

**When you close a gap**
1. Change its Status to `DONE` in Section 5.
2. Tick the matching Phase checklist item in Section 6.
3. Append a Change Log line (Section 12).

---

## 10. Quick reference — where things live

| Concern | File |
|---|---|
| Concurrency/cache/tokens | `packages/core/src/index.ts` |
| Diagnostic types & codes | `packages/diagnostics/src/index.ts` |
| Grammar/tokenizer/parser | `packages/language/src/index.ts` |
| Project format & document | `packages/project-model/src/index.ts` |
| Compiler/sanitizers | `packages/web-engine/src/index.ts` (`WebCompiler`) |
| DevServer/API/Studio | `packages/web-engine/src/index.ts` (`DevServer`) |
| Pipeline/export | `packages/web-engine/src/index.ts` (`ProjectPipeline`) |
| CLI commands | `packages/cli/src/bin.ts`, `packages/cli/src/index.ts` |
| Language server (`nova lsp`) | `packages/cli/src/lsp.ts` |
| VS Code extension | `editors/vscode/src/protocol.ts`, `editors/vscode/src/extension.ts` |
| Syntax spec | `docs/NOVA_SYNTAX_SPEC.md` |
| Performance policy | `docs/PERFORMANCE_BUDGET.md` |
| Benchmark | `benchmarks/run.js`, `benchmarks/fixtures.json` |
| VS Code grammar | `editors/vscode/` |

---

## 11. Open decisions (need a human call)

| # | Decision | Options | Impact |
|---|---|---|---|
| 1 | Desktop shell | Tauri vs Electron vs WebView2-direct | GAP-PKG-01; affects memory budget |
| 2 | Source location convention | UTF-16 offsets vs UTF-8 bytes | LSP/SARIF adapters (`GAP-LSP-01`). Interim: CLI/SARIF treat offsets as UTF-16 code units and emit 1-based line/column; the LSP server emits 0-based UTF-16 positions |
| 3 | Build toolchain | esbuild vs Vite behind `ProjectPipeline` | incremental build (`GAP-PERF-02`) |
| 4 | Media execution | native workers vs WebCodecs-first | GAP-MED-* |
| 5 | Language sugar | **Resolved (GAP-LANG-02):** added top-level `page { ... }` sugar (≡ `component Page { render { ... } }`) and positional content shorthand; `section` remains an explicit element. Serializer emits canonical form | GAP-LANG-02 |

---

## 12. Change Log

| Date | Change | Gaps touched |
|---|---|---|
| 2026-10-18 | Created status tracker from full `research docs/` review + code inventory | — |
| 2026-10-18 | Perf cycle: iterative node clone (7× model init), single-pass `escapeHtml`, hoisted regex/lazy scope (1.7× render), tokenizer/unescape fast paths (1.4× parse); fixed adb port-collision flakiness | supports T1, P1 |
| 2026-10-18 | Shipped `nova explain <CODE>` (full catalog, `--list`) + `nova diagnostics --format=text\|json\|sarif` with `--out`, `--quiet`, `--verbose`, `--strict/--ci`, `--max-warnings`; CI exit codes 0/1/2/3; JSON `schemaVersion`; SARIF 2.1.0 rule/level/region/fix mapping; project-confined offset→line/col; +14 tests (349 total) | GAP-DIAG-01, GAP-DIAG-03 |
| 2026-10-18 | Security foundation: `docs/security/threat-model.md` (assets, trust boundaries, 21 attack scenarios, component rules) + `docs/security/security-baseline.md` (RFC-2119 requirements tagged implemented/partial/planned, security test plan, implemented-vs-required matrix); added `tests/security.test.ts` (path confinement + symlink escape, atomic writes, HTML/CSS/URL sanitizers, compiler XSS, dev-server Host/Origin boundary); +14 tests (363 total) | GAP-SEC-01, GAP-SEC-02 |
| 2026-10-18 | Recovery journal: `writeFileTransactional` / `recoverTransactions` / `RecoveryReport` in `@nova/web-engine` (`<project>/.nova/journal/`, staged `.new` + `.bak` pre-image + `.json` intent record, atomic rename commit, roll-forward/roll-back reconciliation, orphan sweep, out-of-project target discard); `DevServer` reconciles on `start`, exposes `getRecoveryReport()`, routes all 8 project write sites through `persistProjectFile`, and emits `NOVA-SYS-9902` on unrecoverable journal failure; CLI reuses the shared atomic writer and reports recovered writes on `nova dev`; added `tests/recovery_journal.test.ts` (+12 tests, 375 total) | GAP-RT-03 |
| 2026-10-18 | Perf instrumentation (`benchmarks/edit_preview_latency.js`) decomposed an edit→preview round trip: render is ~1.5% of the large-project round trip; the dominant cost was `printNovaElement` — quadratic because each recursion returned a rebuilt subtree string and the parent re-joined it. Replaced with a linear sink-based serializer (byte-identical output, all 375 tests still pass): serialize 82.2 ms → 1.4 ms (57×) on a 1499-node tree; full large round trip 106.6 ms → 27.8 ms (3.8×), op POST 83.1 ms → 11.6 ms. Reprioritized GAP-PERF-01/02 (render/parse already <1 ms; parse cache already exists) | GAP-PERF-01, GAP-PERF-02, supports P1 |
| 2026-10-18 | Client-side hot reload (`@nova/web-engine` `wrapHtml`): replaced the unconditional `window.location.reload()` with an in-place DOM patcher — on SSE `reload` it fetches the fresh preview and keyed-morphs `document.body` (matching on `data-nova-id`), syncing attributes/text and inserting/removing/reordering children, while preserving scroll position, focus and text selection; infra `<script>`/`<style>`/`<link>` nodes are left untouched; `location.reload()` remains only as an error fallback. Studio bridge re-syncs the selection overlay on a `nova:repatch` event. Added `tests/hot_reload.test.ts` (+3 tests, 378 total: script presence, syntax validity via `new Function`, live SSE `reload` broadcast). **Browser morph behavior still needs manual verification (no DOM test env).** | supports A5, P1 |
| 2026-10-18 | Verified hot reload end-to-end through the CLI (`nova dev`): served page contains all hot-patch markers, exactly one `location.reload()` fallback, studio overlay injected. **Decision:** declined pushing HTML over SSE (would move, not remove, the pipeline cost; ~2–5 ms worst-case saving vs added compile-on-notify waste, framing, coalescing and lost robustness). Latency target therefore remains the op POST (~11 ms: serialization + journal IO), not the GET hop | supports A5, P1 |
| 2026-10-18 | Quick-fix engine (`GAP-DIAG-02`): `@nova/diagnostics` gains `computeTextHash` + `applyCodeAction`/`applyUndoEdits`/`validateTextEdits` (version + hash stale guards, bounds and overlap rejection, byte-exact inverse edits). `@nova/language` producers attach `CodeAction`s: unterminated string → safe "insert matching quote" (tokenizer now records the opening quote); raw `style` string → review-risk conversion to structured `style_*` properties + an `open-help` action. `@nova/web-engine` adds project-confined, journal-backed `applyFix`/`undoFix`. CLI adds `nova fix` (dry-run default, `--apply`, `--include-review`, `--code`, `--json`, `--max-fixes`), applying one fix per pass against fresh diagnostics. Added `tests/quickfix.test.ts` (+17 tests, 395 total) | GAP-DIAG-02 |
| 2026-10-18 | CLI diagnostics: `nova doctor` (`doctorProject`: Node version, dir permissions, manifest validity, entry file, `.nova/` cache dir, diagnostics; text + versioned `--json`; exit 0/1). `nova check` rebuilt on `checkProjectResult` returning design §10 exit codes (`0`/`1`/`3`) with `--strict/--ci`, `--max-warnings`, `--quiet`; added `watchProject` (debounced `.nv`/`.json` re-check) powering `nova check --watch`; exported `computeExitCode`. Added `tests/doctor_check.test.ts` (+12 tests, 407 total); verified `doctor`, `check`, and `check --watch` end-to-end via the built CLI | GAP-DIAG-04, GAP-DIAG-05 |
| 2026-10-18 | Conflict-safe source editing (`GAP-EDT-03`): new pure `packages/web-engine/src/merge.ts` (`threeWayMerge` with conflict markers + LCS anchors and a large-input prefix/suffix fallback, `classifyEdit`, `diffLines`, `splitLines`). `DevServer` tracks a per-file agreed base snapshot (`sourceSessions`) recorded on authoritative reads/writes; `GET /__nova_api/source` now returns a content `hash`; `POST` no longer clobbers silently — it compares the on-disk file against the last-agreed base and either writes (no external change), adopts disk (fast-forward when the editor is unmodified), reports `synced`, or returns `409 {conflict,status,base,ours,theirs,merge}`, with `resolution: "mine"\|"theirs"\|"merged"` to finalize. Studio gains a three-column conflict panel (base/editor/disk) with Keep Mine / Take Disk / Use Merged and sends/receives the base hash. Also fixed a pre-existing template-literal escaping bug that corrupted the Studio syntax-highlighter regex and `updateEditorLineNumbers`, which had rendered the entire injected Studio script a SyntaxError (the studio script now parses, guarded by a `new Function` test). Added `tests/edt03_conflict.test.ts` (+20 tests, 427 total); typecheck/build/benchmark green (RSS ≈ 90 MB) | GAP-EDT-03 |
| 2026-10-18 | Expanded element catalog (`GAP-LANG-01`): added `NOVA_ELEMENT_CATALOG`/`NOVA_ELEMENT_TAGS`/`isVoidElement` to `@nova/language` as the single source of truth mapping 30 built-in tags to HTML5 targets + void flags (structural `view/container/card/grid`; landmarks `section/nav/header/footer/main/aside/article`; text/inline `text/heading/link`; controls `button/label/input/textarea/select/option/form`; `list/item`; media `image/video/audio/svg`; `table/row/cell`). Parser recognizes them (`ELEMENT_TAGS` now catalog-driven); serializer lowercases + leaf/void-aware (`text` + void tags print without a children block). Renderer (`renderNode`/`renderNodeAsync`) maps tags through the catalog, defaulting unknown tags to `<div>` so unsafe tags can never be emitted. Studio gains palette buttons for the new elements, rich `createElementNode` defaults, and container-aware drop targets; syntax highlighter tag list expanded. Spec table in `docs/NOVA_SYNTAX_SPEC.md` updated. Added `tests/lang_catalog.test.ts` (+11 tests, 438 total); typecheck/build/benchmark green (RSS ≈ 90 MB) | GAP-LANG-01 |
| 2026-10-18 | **Bug fix (high severity):** the emitted `__nova_reactivity` script (shared by the live preview and `nova build`/`export` via `wrapHtml`) contained corrupted regexes — single-backslash `\s`, `\(`, `\)`, `\/` in the source template literal were consumed by template processing, producing `s`, `(`, `)`, `/` in the output (`/^https?:///i`, `]+s*`), and the entire injected block was a hard `SyntaxError` (verified by parsing the served page and the exported `dist/index.html`). Doubled the escapes so the emitted action regexes are correct; declarative actions now actually evaluate. Added `tests/render_script_validity.test.ts` (+2 tests: every inline preview/export script parses via `new Function`, and a sandboxed `evaluateAction` check for `+=`/`++`/toggle/assign/`navigate`/`openUrl`/reject-unknown). Also aligned the `ROADMAP` §3.2 example (removed a trailing `;` the parser rejects) and the `nova init` scaffold (`state count = 0` to match the spec/serializer) | bug sweep, supports A5/P1 |
| 2026-10-18 | Accessibility attribute model (`GAP-LANG-03`): `@nova/language` adds `ARIA_ATTRIBUTES` (WAI-ARIA 1.2 set), `ARIA_ROLES`, `novaAttributeToHtmlName`, `hasAccessibleName` and `collectAccessibilityDiagnostics(root, uri, …)`. The renderer maps `aria_*`/`data_*` → `aria-*`/`data-*` (previously **silently dropped** because `sanitizeAttributeName` rejected underscores), so ARIA/data attributes now reach the HTML. `@nova/diagnostics` gains `NOVA-LANG-2005` (invalid ARIA attribute/role) and `NOVA-LANG-2006` (missing accessible name for `button`/`link`, missing `alt` on `image`). Analysis runs in `ProjectPipeline.runSync`/`runAsync` so `nova check`/`build`/`export` report a11y warnings (non-blocking; `--strict` fails). Kept out of `Parser.parse` to preserve round-trip/fuzz invariants. Spec gains §3.1. Added `tests/lang_a11y.test.ts` (+9 tests, 449 total); typecheck/build/benchmark green (RSS ≈ 90 MB) | GAP-LANG-03 |
| 2026-10-18 | Page/section & positional shorthand sugar (`GAP-LANG-02`): `@nova/language` parser accepts a top-level `page { ... }` block equivalent to `component Page { render { ... } }` (same single root element or `if`/`for` root; `componentName` = `Page`), and a positional content shorthand where a leading string literal maps to the element's primary text attribute — `text "Hi"` / `text("Hi")` → `content:`, `button "Save"` → `label:`. New `POSITIONAL_CONTENT_ATTR` map restricts sugar to content-bearing elements (`text`/`heading`/`label`/`option`/`item`/`cell`/`link`/`button`); unsupported targets and duplicate content attributes are reported as `NOVA-LANG` errors. The serializer normalizes both forms to canonical output, so sugar round-trips. Spec gains §1.1. Added `tests/lang_shorthand.test.ts` (+13 tests, 462 total); typecheck/build/benchmark green (RSS ≈ 91 MB) | GAP-LANG-02 |
| 2026-10-18 | Responsive breakpoint authoring (`GAP-EDT-02`): per-breakpoint styles are stored as `style_<bp>_<prop>` keys (e.g. `style_md_padding: "8px"`) — pure extension of the generic `styles` map + existing `set_style` op, so **no grammar/model change** and full backward compatibility. `WebCompiler` splits responsive keys out via `splitResponsiveStyleKey` (exports `RESPONSIVE_BREAKPOINTS`), routes a responsive node's base styles into the stylesheet (not inline) under a `data-nv-r="<id>"` selector, and emits mobile-first `@media` rules (xs `max-width:639px`; sm/md/lg/xl/2xl `min-width:640/768/1024/1280/1536px`), ordered base→ascending. Responsive nodes are excluded from the static fragment cache so rules are always emitted. Studio inspector gains a breakpoint selector (`setEditBreakpoint`) that prefixes every style edit and view merge so fields show the active breakpoint value; switching breakpoints resizes the preview iframe so queries fire; `detectPreviewOverflow` surfaces viewport overflow. Empty overrides are omitted by the serializer. Added `tests/edt02_responsive.test.ts` (+7 tests, 484 total); typecheck/tests/build green; benchmark exit 0 (RSS ≈ 91 MB). | GAP-EDT-02 |
| 2026-10-18 | Full inspector controls (`GAP-EDT-01`): the Studio Properties tab gains complete control groups over the existing layout/spacing/appearance fields — Layout (`flex-wrap`, `gap`, `position`, `overflow`), Typography (`font-family`, `font-weight`, `line-height`, `letter-spacing`, `text-align`) and Borders (`border-width`, `border-style`, `border-color`, `box-shadow`). Every control routes through `updateStyle` → `set_style` operation, is persisted by the dev-server operation endpoint as `style_*` attributes, round-trips the serializer, and re-parses. Added `tests/edt01_inspector.test.ts` (+2 tests, 477 total); typecheck/tests green. | GAP-EDT-01 |
| 2026-10-18 | Incremental render + parse (`GAP-PERF-01`, `GAP-PERF-02`). **Render:** `WebCompiler` keys fully-static subtrees by a structural `staticSignature` and reuses a bounded LRU fragment cache (`fragmentCache`/`renderStats` in `CompileOptions`, `RenderFragmentCache`/`RenderCacheStats` exports); `renderNode`/`renderNodeAsync` are cache-checking wrappers over the original uncached bodies; `ProjectPipeline` owns a 512-entry / 8 MB cache + hit/miss stats, cleared on reset and preserved across incremental edits. **Parse:** `incrementalTokenize` reuses the longest safe token prefix (cut at a token start inside the identical prefix) and retokenizes only the tail — provably correct without modeling string state, with a full-retokenize fallback on any unsafe boundary; the `ProjectPipeline` per-file content-hash parse cache feeds it previous source + tokens on change. Added `tests/perf_incremental_render.test.ts` (+7, byte-identical cold-vs-cached incl. bridge IDs, no stale interpolation/style, 30-tree randomized equivalence) and `tests/perf_incremental_parse.test.ts` (+6, 400-edit random chain + offset-preserving parse equivalence). 475 tests / 20 suites; typecheck/build green; benchmark exit 0 (RSS ≈ 90 MB); edit→preview p95 large project ≈ 38 ms (HTTP-bound, render ~1%). | GAP-PERF-01, GAP-PERF-02 |
| 2026-10-18 | **Phase 2/3 regression audit (user-requested):** re-verified all Phase 2/3 surface with the full gates (typecheck 0, 505 tests / 24 suites, `pnpm -r build` clean, benchmark exit 0 RSS ≈ 89.4 MB). Confirmed the two known Phase 2/3 defects remain fixed and guarded by tests: (1) the emitted Studio/`__nova_reactivity` scripts — template-literal backslash escapes were being consumed, producing invalid regexes and a whole-script `SyntaxError`; now every inline script is asserted to parse via `new Function` (`tests/render_script_validity.test.ts`, `tests/edt02_responsive.test.ts`); (2) `incrementalTokenize` prefix-splice correctness for unterminated strings/line continuations — guarded by the 400-edit randomized equivalence test (`tests/perf_incremental_parse.test.ts`). No `TODO`/`FIXME`/`HACK` markers remain in `packages/*/src`. Inspected integration seams added this cycle: motion `animation` and form `model`/`onSubmit` attributes are ordinary attributes so they participate in the static-fragment `staticSignature` (cache invalidates correctly); responsive nodes are still excluded from caching; the model runtime only seeds controls whose state key exists, so an authored `value` is never blanked. | audit, supports Phase 2/3 |
| 2026-10-18 | Forms + data binding (Phase 5): the renderer maps `model: "stateName"` (alias `bind`) on form controls to `data-nova-model` and `onSubmit` on `form` to `data-nova-submit` (raw attributes dropped). The `__nova_reactivity` runtime gains two-way binding — controls are initialized from `window.__nova_state`, write back on `input` (text/number/range) or `change` (checkbox/radio/select), and re-sync on external `nova:state-changed` (skipping the originating edit); numbers bind as numbers, checkboxes/radios as booleans. The action dispatcher handles `submit` with `preventDefault()`. Spec §2 documents binding/`onSubmit`/`animation`. Added `tests/forms_data.test.ts` (+4 tests, 505 total); typecheck/build green. Routing was already shipped (`manifest.routes` + `/__nova_api/routes`). | GAP-MOT-01 (Phase 5 forms/data) |
| 2026-10-18 | Motion engine (`GAP-MOT-01..04`): new **`@nova/motion`** package (`MotionDocument`/`AnimationDef`/`Keyframe` model; `validateMotion` → `NOVA-MOT-1001` invalid keyframe / `1002` unknown animation / `1003` invalid trigger / `1004` duplicate, plus `NOVA-PERF-9002` for non-compositor-friendly properties via `isExpensiveMotionProperty`; `compileMotionToCss` emits `@keyframes` + per-trigger activation + a `prefers-reduced-motion` guard; `compileMotionToWaapi`; `compileMotionRuntime` emits a JS runtime only for `click`/`scroll` using `IntersectionObserver`). Motion lives in `nova.project.json` under `motion` (`@nova/project-model` `NovaProjectManifest.motion`). Elements reference animations with an `animation: "<name> …"` attribute → the compiler emits `data-nv-anim` (skipping the raw attr, dropping unknown names) and injects CSS + runtime into `wrapHtml`; `ProjectPipeline` validates manifest motion (blocking on errors) and warns `NOVA-MOT-1002` for undefined references across the entry tree and all graph components. Studio gains a **Motion ▶** tab (animation picker, timing fields, keyframe cards, playhead scrub preview, enable-on-selection, save) backed by `GET`/`POST /__nova_api/motion` which persists `manifest.motion`. Added `tests/mot01_motion.test.ts` (+17 tests, 501 total); typecheck/build green; benchmark exit 0 (RSS ≈ 89.5 MB). | GAP-MOT-01, GAP-MOT-02, GAP-MOT-03, GAP-MOT-04 |
| 2026-10-18 | **`GAP-MED-02` Phase A — FFmpeg process backend in `@nova/media`:** new `ProcessJobBackend` (generic `ProcessPlanner` → `{ command, args, outputPath }`; `spawn` with **arg-array, `shell:false`**; stderr line streaming → progress; kill-on-cancel; timeout; merged `env`; temp work dir; reads output back to `MediaOutput`). Built-in `createFfmpegPlanner` (`video.poster`, `video.transcode` mp4/webm with `-movflags +faststart`) and `createFfmpegEngine`. Cov: `ffmpegTimeProgress` parser. 6 portable mechanics tests (arg-array verbatim, exit-code, timeout, cancel) + 3 real-FFmpeg tests (poster JPEG SOI, mp4 `ftyp`, cache hit), skipped when `ffmpeg` absent. Typecheck/tests (560)/build/benchmark green. | media, T1, MED-02 |
| 2026-10-18 | **`GAP-AST-01` Phase A + MED-02 extract-frame slice — new `@nova/assets` + Studio media API:** new dependency-free `@nova/assets` package: `scanAssets` builds an index (streaming SHA-256 hash, image/video/audio/font/other classification, **conservative** `.nv` reference tracking — never under-reports usage) exposing `used`/`referencedBy`; `findUnusedAssets`/`findDuplicates`; `importAsset` (dedupe-by-content, atomic write, name-suffix on clash, path-traversal-safe) and `removeAsset` (refuses referenced unless `force`). `@nova/web-engine` gains `media.ts` `extractFrameToAsset` (source → `MediaEngine` `video.poster` → stored project asset) and two REST endpoints: `GET /__nova_api/assets` (index) and `POST /__nova_api/media/extract-frame` (`{ sourcePath, timeSec, format }`). 19 asset tests + 6 pipeline tests + 4 HTTP integration tests (incl. real FFmpeg frame → `assets/media/`); typecheck/tests (589)/build/benchmark green. | assets, web-engine, MED-02, AST-01 |
| 2026-10-18 | **`GAP-MED-01` Phase A — new `@nova/media` MediaEngine (image job foundation):** new workspace package with `MediaEngine` (policy) + pluggable `JobBackend`: one **Governor** (shared concurrency + in-flight byte budget, oversized-job deadlock guard), content-hash **`MediaCache`** (`BoundedLRUCache`-backed, order-independent param keying), cancel propagation, and `stats`. `WorkerJobBackend` runs jobs on the `@nova/core` `WorkerPool`; ships a codec-free raw-RGBA `image.downscale` reference worker (`RAW_IMAGE_WORKER_CODE`, `createRawImageEngine`) so it works with **no native deps**. `sharp`/FFmpeg codecs come next (no `sharp` in CI). 10 tests in `tests/media_engine.test.ts`. Typecheck/tests (551)/build/benchmark green. | media, T1, MED-01 |
| 2026-10-18 | **Media design spec (docs only):** expanded `docs/FEATURE_PLAN.md` MED-01..03 into a concrete, opinionated plan — a **MediaEngine** with two backends behind **one governor** (`WorkerPool` for JS/WASM/`sharp`, `child_process.spawn` for FFmpeg), content-hash cache, cancellable/progress; an **image format ladder** (SVG+SVGO for logos/line-art, VTracer for flat raster, AVIF→WebP→JPEG for photos, WebP-lossless, animated WebP, LQIP/ThumbHash placeholders, `<picture>`); and a **video task→pick table** (AV1→H.264+VP9, hwaccel, `-c copy` trim/repackage, `+faststart`, HLS/CMAF + DASH/LL-HLS, animated WebP/AVIF loops, poster/sprite), noting video cannot become SVG. Tied `RT-01` Phase B to the MediaEngine backends and refreshed §4 build order. No code change. | docs, MED-01/02/03, RT-01 |
| 2026-10-18 | **`GAP-RT-01` Phase A — `WorkerPool` (worker isolation foundation):** new `WorkerPool` in `@nova/core` — a bounded `worker_threads` pool (default 1 worker, configurable `size`/`maxQueue`/`taskTimeoutMs`/`idleTimeoutMs`), lazy spawn, FIFO scheduling, per-job `CancellationToken` (cancels queued jobs and terminates+respawns the in-flight worker), per-call or pool-default timeout (`WorkerTimeoutError`), worker-crash recycle with `onWorkerError`, `onProgress` forwarding, and `stats`/`whenIdle`/`destroy`. Documented wire protocol (`__novaType: job\|progress\|result`). 14 tests. Phase B (analysis worker + DevServer/editor wiring) is the next slice. Typecheck/tests (541)/build/benchmark green. | core, T1, RT-01 |
| 2026-10-18 | **Component SDK: prop defaults + slots (RFC-08, smallest gap):** the renderer's `componentResolver` now receives a `ComponentInstantiation` (`{ attributes, children }`) and may return `ElementNode \| ComponentResolution` (`{ root, props?, slots? }`). `@nova/project-model` adds `ComponentPropSpec.default`, `ComponentDefinition.resolve(instantiation)`, `ComponentInstantiation`/`ComponentResolution`/`ComponentResolver` types, and `validateInstantiation` treats a prop with a default as satisfied. `@nova/web-engine` adds engine-generic slot filling: `data-nova-slot="<name>"` marks an outlet that receives the instantiation's enclosed children (default slot = `default`; plain resolvers get this too), and instance attributes override declared defaults. `createResolver()` now returns rich `ComponentResolution`s. Fully backward compatible (plain `(name) => ElementNode` resolvers unchanged). 6 new tests in `tests/component_sdk.test.ts`. Typecheck/tests (527)/build/benchmark green. | project-model, web-engine, T1, Phase 5 |
| 2026-10-18 | **Budget single-source-of-truth + feature plan doc:** added `PERFORMANCE_LIMITS` (+ `DEV_SERVER_RSS_BUDGET_BYTES`, `HARNESS_RSS_CEILING_BYTES`, `isDevServerRssUnderBudget`, `isHarnessRssUnderCeiling`) to `@nova/core` as the one place the memory budgets live. Wired the DevServer status endpoint (8 `underBudget` sites + 2 `targetMB` fields), the Studio memory meter (text + warn/danger thresholds + markup), and `benchmarks/run.js` (gate booleans + display values) to read from it, so harness/endpoint/UI can no longer drift. `docs/PERFORMANCE_BUDGET.md` §2.1 now names `@nova/core` as the source of truth. Also added `docs/FEATURE_PLAN.md` — the complete feature inventory (built/partial/not-started) with build/use/integration guidance for every unfinished item. Typecheck/tests/build/benchmark green. | docs, T1, P1, supports Phases 6–8 |
| 2026-10-18 | **Memory-budget clarification + measurement isolation (harness/docs only; no runtime change):** corrected a long-standing conflation — the benchmark's "100 MB" is the **DevServer core sample** (< 100 MB, CI gate) while the "~90 MB" figure was the **driver process** at end-of-run against a looser 250 MB smoke cap. Because the old harness ran `DevServer` in-process, the core sample was inflated by the driver's fixtures/ASTs. Fix (option A): new `benchmarks/dev_server_probe.js` runs the DevServer in a **dedicated child process** (`spawnSync --expose-gc`) and reports its own post-GC RSS; `run.js` names both scopes (`DEV_SERVER_RSS_BUDGET_MB=100`, `HARNESS_RSS_CEILING_MB=250`) and **fails the core gate if the probe can't report** (never passes on a missing sample). **Finding: the isolated DevServer is ~66 MB of 100 MB → ~34 MB headroom** (driver baseline ~42 MB, harness end-of-run ~81 MB), i.e. the old ~91 MB reading over-counted by ~25 MB. `docs/PERFORMANCE_BUDGET.md` gains §2.1 (scopes + isolation note + why 100 MB < desktop targets) and §2.2 (on-demand worker budgets: image ≤256 MB, video/FFmpeg ≤512 MB, AI model-dependent; core budget never raised). Roadmap §7 budget table corrected. Benchmark exit 0. | docs, T1, P1, supports Phases 6–8 |
| 2026-10-18 | **Custom component SDK surface (Phase 5):** new `packages/project-model/src/component-sdk.ts` (re-exported from the package entry) gives external code a stable way to define and register components without touching engine internals: `defineComponent(spec)` / `validateComponentSpec` / `createComponentRegistry` (`register`/`unregister`/`get`/`has`/`list`/`clear`/`createResolver`/`registerInto(graph)`) / `validateInstantiation` / `ComponentDefinitionError` / `NOVA_COMPONENT_API_VERSION`. A `ComponentSpec` is inert data — `props` (typed/required metadata), `state`, `styles`, and either a `template` (single node / list / string) or a pure `render(ctx)` function — lowered **deterministically** to `ElementNode`s (ids `nv-sdk:<Name>:<path>`) so the fragment cache and Studio bridge stay correct. It reuses the existing `componentResolver` seam: `registerInto(graph)` registers under `nova:sdk/<Name>`, after which `WebCompiler`/`ProjectPipeline` expand SDK components exactly like native ones (verified end-to-end). Safety: no DOM/`eval`, render invoked in try/catch, and names, tags, prop/attr/style keys, nesting depth (64) and node count (4096) are validated; `__proto__`/`constructor`/`prototype` keys rejected. Diagnostics reuse the catalog (`NOVA-PROJ-3004` invalid definition, `NOVA-EXT-8003` API-version mismatch, `NOVA-EXT-8001` duplicate registration) so no new codes were added. Added `tests/component_sdk.test.ts` (+16 tests, 521 total); typecheck/build green; benchmark exit 0 (RSS ≈ 91 MB). Full package manager + plugin permission API remains `GAP-EXT-01`. | Phase 5 SDK, supports `GAP-EXT-01` |
| 2026-10-19 | **Whole-codebase bug audit + 6 fixes:** (1) `@nova/media` `Governor.canAdmit` no longer requires an empty waiter queue — the old `active === 0 && waiters.length === 0` predicate deadlocked an *oversized* job that had already been admitted while smaller jobs queued behind it (now `return this.active === 0`; regression test in `tests/media_engine.test.ts`); (2) `@nova/core` `WorkerPool.removeWorker` now clears the idle timer on abnormal worker exit (timer/closure leak); (3) path-prefix false-positive on sibling dirs like `..foo` fixed in `@nova/assets` `isInside`, `@nova/web-engine` `assertPathInside`, and `@nova/cli` (`rel === ".." \|\| rel.startsWith(".." + sep)`); (4) `benchmarks/edit_preview_latency.js` `measureHttpRoundTrip` wrapped in `try/finally` so the server always stops on throw; (5) `ProcessJobBackend.close()` SIGKILLs tracked in-flight children (`Set<ChildProcess>`); (6) documented the `MediaCache` `cached` flag as a best-effort global-hit counter (inaccurate under a shared concurrent engine). Gates: typecheck 0, **592 tests / 31 suites**, `pnpm -r build` clean, benchmark exit 0 (core 72.73 MB < 100 MB gate; harness < 250 MB). | audit, media, core, assets, cli, T1 |
| 2026-10-19 | **Studio media UX (Phases 1–2): right-click menu + trim/crop/convert.** Bridge forwards `contextmenu` (`nova:contextmenu` with `{id,x,y,currentTime,duration}`). Parent Studio gains `showMediaMenu` (per-type items: `<tag>` title; video = "Extract frame as image @ Ns" + "Trim / Crop / Convert…"; Duplicate / Delete / Copy ID), `cloneNodeWithFreshIds`/`duplicateNodeById`, `extractFrameFromVideo` (POST `/__nova_api/media/extract-frame` → `insert_child` an `<image>` after the video), and a modal `#__nova_media_dialog` (`openMediaDialog`: `<video>` preview, mp4/webm preset, Trim (start/duration), Crop (x/y/w/h), Convert (CRF/width) → `/__nova_api/media/trim\|crop\|convert` → `insertResultVideoAfter`). Server: `processMediaToAsset` + `POST /__nova_api/media/{trim,crop,convert}` (`video.transcode`; outputs `assets/media/<stem>-{trim\|crop\|converted}.{mp4\|webm}`; 400 on missing/invalid fields) and `GET /assets/*` static serving (MIME map, `assertPathInside` confinement). FFmpeg planner `video.transcode` extended with `-ss`/`-t` + `crop`/`scale` filters. **Also fixed a template-literal escaping bug** introduced in the same pass: an embedded `previewUrlForSrc` regex with single-backslash `\/`/`\.` was consumed by template processing (invalid regex); rewritten backslash-free and the render-script validity test now also parses the **Studio shell + bridge** inline scripts. Gates: typecheck 0, **605 tests / 31 suites**, build clean, benchmark exit 0. | media, assets, web-engine, MED-02, AST-01 |
| 2026-10-19 | **LSP adapter `GAP-LSP-01` (FEATURE_PLAN §2.2) + real VS Code extension.** New `packages/cli/src/lsp.ts`: a **zero-dependency** stdio JSON-RPC LSP 3.17 subset (no `vscode-languageserver`) — `LineIndex` (offset↔0-based UTF-16), `applyContentChanges` (full + incremental), framing (`encodeMessage`/`StreamTransport`) and a test `MemoryTransport`. Server handles `initialize`/`initialized`/`shutdown`/`exit`, incremental didOpen/didChange/didSave/didClose, `publishDiagnostics` (parse diagnostics + `collectAccessibilityDiagnostics`), `codeAction` (maps diagnostic `fixes`→`WorkspaceEdit`), `hover` (element/component/keyword/state), `completion` (catalog tags, keywords, attributes incl. ARIA, state/props from the active doc) and `definition` (go-to-component). Wired as `nova lsp [--stdio]` (`bin.ts` + help); `@nova/cli` re-exports the LSP surface. `editors/vscode` becomes a real extension: `src/protocol.ts` (dependency-free framing + `LspClient`) and `src/extension.ts` (spawns `nova lsp`; registers diagnostics collection + quick-fix/hover/completion/definition providers; `nova.lsp.*` config; `activationEvents: onLanguage:nova`, `extensionKind: workspace`), compiled to `out/` and repackaged into `nova-tools-1.0.0.vsix`. Also fixed the shipped TextMate grammar/config to match the current block syntax (it previously targeted an HTML-like `<Tag>`/`action` dialect; block comments removed — the tokenizer rejects `/* */`). Tests: `tests/lsp.test.ts` (14, incl. a **real stdio `nova lsp` handshake**) and `tests/vscode_protocol.test.ts` (4, incl. live client↔server interop). Gates: typecheck 0, **649 tests / 34 suites**, build clean. | GAP-LSP-01, GAP-DIAG-03, T2, editors |
| 2026-10-19 | **Asset management UX + `-c copy` trim (AST-01 / MED-02 completion).** **Studio:** new **Assets** toolbar button + `#__nova_assets_panel` (fixed panel) — lists the index from `GET /__nova_api/assets` with kind/size/`unused`/`duplicate` badges, **Insert** (image/video/audio node at the selection via the operation API), **Remove** (confirm + `--force`-style retry on `409`), **Import files…** and **drag-drop** upload. **REST:** `POST /__nova_api/assets/import` (`{ name, dataBase64, subdir? }` → `importAsset`, dedupe, `413` over the 64 MB cap, `400` on empty/decoded-empty) and `POST /__nova_api/assets/remove` (→ `removeAsset`; `409` + `referencedBy` when referenced, `404` when missing). **CLI:** `nova assets [list|import|remove]` backed by new `assetsProject()` in `@nova/cli` (`--unused`, `--duplicates`, `--json`, `import <file...>` `--name`/`--subdir`, `remove <path>` `--force`; exit `0`/`1`/`2`); `@nova/assets` added to the CLI deps. **Media:** FFmpeg planner `video.transcode` gains lossless **`copy: true`** (`-c copy -avoid_negative_ts make_zero`), rejected in combination with crop/scale; `POST /__nova_api/media/trim` accepts `{ copy: true }` (outputs `-repack`). Tests: `tests/assets_cli.test.ts` (new, 13), REST import/remove + Studio panel presence in `tests/media_api.test.ts` (+8), planner `-c copy` arg/copy+filter + real-FFmpeg repack in `tests/media_process.test.ts` (+4). Verified the built CLI end-to-end (`assets` list/import/remove/`--json`). Gates: typecheck 0, **631 tests / 32 suites**, build clean, benchmark exit 0 (core 72.82 MB). | assets, cli, web-engine, media, AST-01, MED-02 |
| 2026-10-19 | **`GAP-RT-01` Phase B — off-thread analysis (FEATURE_PLAN §3.1).** `@nova/web-engine` gains a single pure `analyzeDocument` core (tokenizer+parser+optional a11y), a **worker entry** `analysis.worker.ts` speaking the `WorkerPool` job protocol, and `AnalysisScheduler` — auto-detects the compiled `dist/analysis.worker.js` (CJS `__filename` neighbour), one bounded worker (`maxQueue 32`, per-job timeout 10 s, idle reaper 15 s, `stdout/stderr: false`), and **downgrades to inline on any worker-infrastructure failure** (syntactically broken script, crash, timeout) while rethrowing genuine analysis errors. **DevServer:** new `POST /__nova_api/analyze` (`{ text, uri?, version? }` → `{ diagnostics, componentName, parseMs, mode }`; 400 non-string, 413 > 2 MB) executed via the scheduler; `/__nova_api/status` now reports `analysis: { mode, queued/running/workers/completed/failed/timedOut/cancelled, lastParseMs }`; `stop()` disposes the pool; `DevServer.analyzeSource()` exposed to embedders/LSP. **Studio:** the source editor now runs debounced (300 ms) live analysis against `/__nova_api/analyze` during typing and drives the existing diagnostics badge (backslash-free JS so `renderStudioHtml` stays byte-true). Tests `tests/rt01_phase_b.test.ts` (8): inline parity, broken-worker fallback + `inlineFailures`, per-call `forceInline`, real `dist` worker run (auto-skipped without a build) asserting worker/inline output equality, REST analyze good/bad + status payload, size guards, programmatic `analyzeSource`. Gates: typecheck 0, **673 tests / 36 suites**, `pnpm -r run build` clean, benchmark exit 0 (DevServer core 73.07 MB < 100 MB, harness 92.53 MB < 250 MB). | GAP-RT-01, T1, perf, supports Phases 6–8 |
| 2026-10-19 | **Phase 1 audit: all 13 confirmed codebase defects fixed (test-first).** New `tests/phase1_audit.test.ts` (16 tests) reproduces each defect, then the fix landed in-package. **Language:** `incrementalTokenize` no longer reuses a trivia span that isn't pure whitespace (comment rewrite `//`→`/` now matches cold tokenize); serializer emits block form for leaf/void tags carrying children (input children survive round-trip); missing-colon attribute resync breaks out of the attribute paren loop at `{` (children body parses; exactly one diagnostic); `hasAccessibleName` now accepts `alt`. **Assets:** `sanitizeFileName` prefixes `_` for Windows reserved names (CON/PRN/AUX/NUL/COM1-9/LPT1-9, case-insensitive) and strips trailing dots/spaces; `removeAsset` refuses directories/unresolvable paths. **Project model:** `registerInto` catches lowering failures and reports `PROJ_INVALID_CONFIG`-class diagnostics (also propagates `ComponentDefinitionError.diagnostics`); `validateInitialTree` is iterative DFS (20k-deep tree validates; dup/cycle/corrupt still caught). **Motion:** `validateMotion` validates `delay` (`isValidDuration`). **Media:** `stableStringify` distinguishes `undefined`/`NaN`/±`Infinity` (cache keys no longer collide). **CLI:** `fixProject` honors `maxFixes` as a hard cap (`pass < maxFixes`); unknown command → stderr + exit 2 (no-arg still prints help, exit 0); `nova dev` invalid port → exit 2 per the documented CI exit policy. **LSP/extension:** `offsetAt` never lands inside a CRLF pair; `relatedInformation`/quick-fix ranges resolve against each target document's own line index; `didClose` fires `onPublishDiagnostics` callback; `Content-Length` header match anchored per line (both `packages/cli/src/lsp.ts` and `editors/vscode/src/protocol.ts`); extension pending-map correlates ids verbatim, marks `disposed` on close, maps LSP→VS Code severity (1-based→0-based), no longer drops docs opened before `initialize` returns, handles spawn `error`/stdin EPIPE, drains stderr, catches provider rejections. Extension compiled to `out/`; repackaged `nova-tools-1.0.0.vsix` via `%TEMP%\opencode\repack_vsix.ps1`. Gates: typecheck 0, **665 tests / 35 suites**, `pnpm -r run build` clean, benchmark exit 0 (DevServer core 73.01 MB < 100 MB, harness 92.53 MB < 250 MB). | audit, Phase 1 |
| 2026-10-19 | **GAP-MED-01 Phase A - image ladder (`sharp` + `@neplex/vectorizer` + SVGO).** @nova/media gains a real image pipeline: new packages/media/worker-code/image-worker.js (plain CommonJS worker, evaluated via the existing `WorkerPool` job protocol) implementing four job kinds - `image.ladder` (AVIF/WebP/JPEG/PNG at multiple widths -> per-format base64 ladder + `srcset` strings + a ready-to-paste `<picture>` element), `image.optimize` (single re-encode/resize), `image.trace` (raster -> SVG) and `image.optimize-svg` (SVGO optimization). **Protocol:** handlers return the `WorkerMediaResult` contract `{ output, format, width, height, meta }` (`output` = base64 bytes) so the existing `normalizeWorkerOutput` accepts them. **New deps:** `sharp@0.33` (libvips) + `@neplex/vectorizer@0.1` (NAPI/WASM raster->SVG tracer; the npm `vtracer` package was rejected - it is a *remote tracing-server client*, not a tracer) + `svgo@3`. **Loader:** `getImageWorkerCode()` in `src/image.worker.code.ts` reads the worker file at runtime (never inlined into TS, so the worker stays plain JS). **Engine:** `createImageEngine()` wires the worker into the existing governor/cache/cancel machinery (`MediaEngine` + `WorkerJobBackend`). Tests: `tests/media_image_ladder.test.ts` (6) covering ladder/srcset/picture, optimize (real WebP magic bytes), trace (SVG round trip), SVGO (dimensions removed) and cache hits. Gates: typecheck 0, **689 tests / 39 suites**, `pnpm -r run build` clean, benchmark exit 0 (DevServer core 65.71 MB < 100 MB, harness under the 250 MB smoke cap). | GAP-MED-01, media, T1 |
| 2026-10-19 | **GAP-RT-01 Phase C - the project pipeline runs in a child process.** Measured first: for a 60-component project the *render* is 0.1 ms while parse+graph+compile is ~65 ms - so the render was never the bottleneck and the whole pipeline was moved instead. New packages/web-engine/src/pipeline.worker.ts (child entry, newline-delimited JSON over stdin/stdout) requires the **same compiled @nova/web-engine module** the server uses (one implementation, no copied pipeline) and returns a JSON projection (html, diagnostics, entryRoot, component roots, entryState). New PipelineScheduler (in packages/web-engine/src/pipeline.scheduler.ts) owns a long-lived worker: one job at a time, a newer revision supersedes the running job (kill + abandon, older callers answered by the newer job - the same coalescing contract as ProjectPipeline.executeAsync), explicit cancellation rejects pending callers, and **any** worker failure falls back to an in-process run (correctness never depends on the worker). PipelineResult gained entryState so the parent no longer needs the worker-side parse cache. DevServer: the preview path now runs through the scheduler (cancelled/superseded jobs serve the last good preview with a warning instead of failing), GET /__nova_api/jobs and /__nova_api/status expose pipeline stats (mode, running/queued, completed/failed/cancelled, lastMs, worker RSS), and the Studio status bar gained a pipeline badge (idle/compiling/queued). The worker is a **separate process**, so its caches sit outside the 100 MB DevServer core budget - and its RSS is reported separately by the benchmark instead of being hidden: core 73.23 MB (gate) + worker 59 MB. Tests: 	ests/rt01_phase_c.test.ts (9) covering inline parity, missing-worker fallback, coalescing, cancellation, child-process byte-identical output, warm worker, jobs endpoint and the Studio badge. Gates: typecheck 0, **698 tests / 40 suites**, pnpm -r run build clean, benchmark exit 0. | GAP-RT-01, T1, perf, supports Phases 6-8 |
| 2026-10-19 | **GAP-RT-02 - the memory governor (graceful degradation).** New `MemoryGovernor` in `@nova/core`: samples the process RSS + free system memory, escalates `normal -> reduced -> critical` and recovers with hysteresis (memory must fall below a lower watermark, so the mode never flaps). Under pressure it calls *registered reducers* only - and those reducers are cache/worker operations by construction, so **the governor can never touch a user's source files**. `BoundedLRUCache` gained an `onEvict` observer and a `trim(targetBytes)` method (releases the oldest entries, reports the bytes freed). DevServer registers four reducers - render-fragment cache and parse cache (halved in reduced mode, dropped in critical) plus the pipeline worker and analysis worker (released so the next job respawns them) - polls every 2 s, and exposes the snapshot on `/__nova_api/status` and `/__nova_api/jobs`; the Studio status bar gained a memory badge (normal / reduced / critical with the released MB). `AnalysisScheduler.releaseWorker()` and `PipelineScheduler.releaseWorker()` were added for the governor. Tests: `tests/rt02_governor.test.ts` (12) covering escalation, reducer-once-per-level, hysteresis recovery, low-free-memory escalation, failing-reducer isolation, unregistration, cache trimming, the DevServer snapshot, the Studio badge, and an explicit assertion that source files are byte-identical after cache shedding. Gates: typecheck 0, **710 tests / 41 suites**, `pnpm -r run build` clean, benchmark exit 0 (core 78.14 MB < 100 MB, worker 63.56 MB reported separately). | GAP-RT-02, T1, perf |
| 2026-10-20 | **Full-codebase bug audit + MED-01 completion (40 verified findings, all fixed).** Four independent audits (language/project-model, cli/diagnostics, web-engine, media/assets/core) ran against the built code and produced **40 findings verified by execution**; every one is now fixed with a regression test. **CRITICAL:** (1) the memory governor could kill the in-flight pipeline worker, wedging the scheduler so **every later preview request hung forever** - the scheduler now tracks jobs per key, answers callers when the worker dies (re-running the job in-process), starts queued jobs for other routes, and treats a governor release as intentional (restart with a fresh worker) rather than a crash; (2) PipelineScheduler never settled callers when the worker died or was killed; (3) the image worker could not load sharp/svgo/@neplex/vectorizer at all - an eval-ed worker resolves equire from process.cwd(), so the whole image pipeline failed outside the package directory; the worker is now a **real file** (worker-code/image-worker.js) started via workerScript, so its requires resolve against the package. **MAJOR:** emoveAsset deleted any project file (not just assets), importAsset --subdir ../x escaped the assets directory, the asset watcher never noticed source edits (stale used/unused badges), image.optimize reported the source instead of the encoded dimensions, ladder srcset claimed widths the file did not have, the FFmpeg poster format could path-traverse out of the job work dir, mp4 transcoding failed for odd-sized sources, BoundedLRUCache.set **hung forever** when the oldest key was undefined, the parser **crashed with a stack overflow** on 20k-deep documents and the serializer silently truncated everything below depth 512, dotted attribute values (content: item.name) were truncated to item, the positional shorthand overwrote an already-declared attribute, unknown escapes swallowed their backslash, multi-word CSS properties written with underscores (the form the language quick fix itself generates) were dropped from the compiled CSS, the Studio route map HTML-escaped a file name into a script context, pplyCodeAction wrote another file's edits into the buffer, a failed journaled write was **rolled forward** by the next recovery, and the CLI violated its own exit policy (missing manifest -> 1 instead of 2, internal failure -> 1 instead of 3, 
ova assets remove outside the project crashed with a stack trace). **MINOR** fixes: the memory governor now de-escalates critical -> reduced, the coalescing queue notifies superseded callers (with a reason), MediaCache keys distinguish Date/Map/class instances, a queued media job can be cancelled while waiting, 
ova check shows warnings instead of hiding them, 
ova doctor fails on blocking errors, 
ova assets list --unused --json counts the rows it returns, 
ova fix --apply no longer lists applied fixes as available, page {} no longer reports a missing render block, void elements reject children, and alidateInstantiation reports unknown props. **MED-01 completed:** the ladder now also returns an **LQIP blur placeholder**, the **dominant colour** and the intrinsic size, emits **1x/2x (retina)** variants, and generateImageLadder() stores the variants under ssets/images/ with **hash-addressed names** (hero-320w.webp), returning per-format srcset + a ready-to-paste <picture>; new CLI 
ova media ladder <image> [--widths] [--formats] [--quality] [--retina] [--json]. New tests: 	ests/core_fixes.test.ts, 	ests/assets_fixes.test.ts, 	ests/media_fixes.test.ts, 	ests/language_fixes.test.ts, 	ests/web_engine_fixes.test.ts, 	ests/cli_fixes.test.ts, 	ests/diagnostics_fixes.test.ts, 	ests/media_ladder.test.ts (+59). Gates: typecheck 0, **783 tests / 49 suites**, pnpm -r run build clean, benchmark exit 0 (core < 100 MB). | audit, all packages, MED-01, RT-01, RT-02 |
| 2026-10-20 | **GAP-RT-01 Phase C (completion) - the asset index moves off the event loop, and missing image codecs fail cleanly.** Measured first: `scanAssets` hashes every file, costing **368 ms for 300 assets**, and `/__nova_api/assets` called it synchronously on *every* request (the Studio polls it) - blocking the whole server. New `AssetIndexScheduler` (`packages/web-engine/src/assets.scheduler.ts` + `assets.worker.ts`) runs the scan in a worker thread and serves the last index **stale-while-revalidate** (fresh index returned at once; a stale index returned at once with a background refresh; the cache is invalidated on import/remove), with an in-process fallback. The endpoint now reports `stale`/`refreshing`. **Codec detection:** `findMissingImageCodecs()`/`MediaCodecsUnavailableError` make a missing `sharp`/`svgo`/`@neplex/vectorizer` an actionable configuration error ('Image codecs are not installed (missing: ...) Install them with: pnpm add -w sharp svgo @neplex/vectorizer') instead of a raw 'Cannot find module' from inside the worker; `nova media ladder` reports it as **exit 2** rather than an internal failure. Tests: `tests/assets_scheduler.test.ts` (8) covering caching, stale-while-revalidate, invalidation, worker/inline parity, codec detection and the DevServer endpoint. Gates: typecheck 0, **791 tests / 50 suites**, `pnpm -r run build` clean, benchmark exit 0 (core 77.94 MB < 100 MB, worker 63.72 MB reported separately). | GAP-RT-01, MED-01, perf |
| 2026-10-20 | **DIAG-06 (nova.toml suppressions) + DIAG-07 (real codes from real producers) + MED-01 export wiring.** **DIAG-06:** new `@nova/diagnostics` suppression module (TOML via `smol-toml`): `[diagnostics] "NOVA-LANG-2006" = "off"` severity overrides (off/error/warning/info/hint) and `[[suppressions]]` entries with optional `path`/`reason`/`expires`; **fatal security/integrity codes (NOVA-SYS-9901/9902) can never be silenced**, **expired suppressions resurface** (the diagnostic returns plus a new catalogued `NOVA-PROJ-3005`), unknown codes are reported, and a malformed config is reported instead of throwing. `nova check`/`nova diagnostics` now apply the project's `nova.toml` and print what was suppressed, expired, rejected or unknown. **DIAG-07:** audited the catalog - 16 of 38 codes were never produced by any subsystem. Wired real producers for 14 of them: **SYNC-4002/4003** (source changed externally / conflict on the Studio source route), **SYNC-4004** (a visual edit that cannot be mapped onto the current document), **PROJ-3002** (a referenced local asset that does not exist - now reported by the pipeline as a warning), **LANG-2001** (a component reference with no matching component), **RUN-6002** (the preview requesting a missing resource), **BUILD-5001/5003** (build aborted on source errors / output write failed), **MEDIA-7001/7002** (unsupported media / media job cancelled) and **SYS-9901** (a background worker crashed). The remaining codes with no owning subsystem yet (`NOVA-LANG-2004` deprecated feature, `NOVA-EXT-8002` plugin permission) are now marked `status: "reserved"` in the catalog so `nova explain` still documents them honestly. A guard test (`tests/diag07_coverage.test.ts`) fails if any catalog code has neither a producer nor the reserved marker. **MED-01 export:** `nova export --optimize-assets` now generates the responsive ladder (AVIF/WebP/JPEG, hash-addressed) and rewrites each `<img>` into a `<picture>` with the per-format `srcset` and the inlined LQIP placeholder, instead of only copying the original. New tests: `tests/export_ladder.test.ts` (2), `tests/diagnostics_suppressions.test.ts` (15), `tests/diag07_coverage.test.ts` (2). Gates: typecheck 0, **810 tests / 53 suites**, `pnpm -r run build` clean, benchmark exit 0 (core 78.02 MB < 100 MB, worker 64.14 MB reported separately). | GAP-DIAG-06, GAP-DIAG-07, MED-01 |
| 2026-10-20 | **Production build flags on `nova build`, a ladder that never enlarges, and the Studio blur-up preview (LQIP).** (1) `nova build` had no way to produce a production output - only `nova export` knew `--minify` / `--optimize-assets`, so a release built with `nova build` silently got an unminified page with no responsive images; `nova build --minify --optimize-assets` now behaves like the equivalent export (the optimized build is asynchronous, because the ladder runs in the image worker) and names the flags it applied. A build that cannot optimize an image (e.g. a missing native codec) no longer fails silently: `PipelineResult` gained a `warnings` channel and the reason is reported, so a skipped ladder never looks like a successful optimization. (2) The ladder encoded one variant per *requested* width, but sharp never enlarges, so every width above the source size produced the same image - a 400px source wrote six identical files and a srcset that listed the same file six times; the worker now drops the widths above the source size and every actual width is listed once. (3) The Studio preview now shows the blur-up placeholder: a new `image.lqip` worker job and `generateImagePlaceholder()` build the tiny placeholder + dominant colour without writing anything, `POST /__nova_api/media/lqip` serves it, and the Studio applies it to every local preview image (remote and inline images are untouched) and fades the real image in - with an `LQIP: on/off` toolbar toggle. **Drive-by fix:** `nova help`, `nova --help` and `nova -h` reported an unknown command and exited 2, because they shared the `default` branch with the unknown-command error. New tests: `tests/build_optimize_assets.test.ts` (7), `tests/studio_lqip.test.ts` (10), plus the help regression in `tests/cli_fixes.test.ts` and the width test in `tests/media_ladder.test.ts`. Gates: typecheck 0, **830 tests / 55 suites**, `pnpm -r run build` clean, benchmark exit 0 (core 66.89 MB < 100 MB). | MED-01, AST-01, DX |
| 2026-10-20 | **AST-01 CLI watch mode - `nova check --watch` really watches now.** The documented `--watch` flag was **broken**: the `break` of the `check` command sat *inside* its `else` branch, so the watch mode fell through into the next command and the CLI answered `Unknown 'nova media' subcommand '--watch'` and exited 2 - the flag had never worked. The watcher itself was also rebuilt on **chokidar**: the old `fs.watch(..., { recursive: true })` silently did nothing on Linux (recursive watching is macOS/Windows only) and, on Windows, reported every file of `node_modules`, so a single install triggered a re-check storm. Now `nova check --watch` re-checks when a **source**, the **manifest**, the **`nova.toml` suppressions** or an **asset** changes, ignores `node_modules`/`dist`/`.git`/`.nova`, prints a `-- re-checked <time> --` banner per pass, and only announces `Watching for changes` once the watcher is really armed (a change made in the tick the watcher becomes ready was absorbed into its baseline and silently lost). Two chokidar details cost real debugging time and are now handled: chokidar emits `ready` **once per watch target**, so several targets report being ready before all of them are armed - the implementation therefore watches the project root as a single target and filters the events itself; and a change made in the same tick as `ready` is swallowed, which is why the watcher exposes a `ready` promise. New tests: `tests/cli_watch.test.ts` (8) covering the source, manifest, `nova.toml` and asset triggers, the ignored build folders, the stop behaviour and the command line itself. Gates: typecheck 0, **838 tests / 56 suites**, `pnpm -r run build` clean, benchmark exit 0. | AST-01, DX |
| 2026-10-20 | **GAP-SEC-03 - dependency and secret scanning in the development workflow.** New `nova security` command (`packages/cli/src/security.ts`), zero-dependency by design - a security tool that adds a supply-chain risk of its own is not worth much. **Secret scan:** a small set of high-signal rules (GitHub/npm/Slack/Stripe/Google/AWS/LLM tokens, JWTs, PEM private keys, credentials in URLs, and a catch-all for credential-shaped assignments). **A secret is never printed:** a finding reports the rule, the project-relative file, the line and a fingerprint (the first 12 hex digits of the SHA-256 of the value), so the same credential is recognisable across files but cannot be reversed - and no log, CI transcript or JSON output ever contains the value (DEP-3). **Dependency scan:** unpinned dependency versions, dependencies with an install script (it runs with the developer's privileges), lockfile entries without an integrity hash, and the package manager's advisory audit (which reports that it could not run instead of pretending the dependencies are fine). **Disposition (DEP-2):** the findings are ordinary diagnostics and flow through the `nova.toml` suppressions, but a `NOVA-SEC-*`/`NOVA-DEP-*` finding may only be accepted with a **documented reason** - a blanket `"off"` is now rejected, and an acceptance without a reason is rejected as well, so a finding can never be silently ignored. The acceptances are reported by every scan and expire. The repository's own accepted findings are recorded in the root `nova.toml` (the version ranges are pinned by the committed lockfile; `sharp` needs its install script to verify the prebuilt binaries). New CI workflow (`.github/workflows/ci.yml`): typecheck, tests, build, the memory benchmark, the secret scan and the dependency audit - the policy is documented in `docs/security/dependency-and-secret-policy.md`. New tests: `tests/security_scan.test.ts` (22). Gates: typecheck 0, **860 tests / 57 suites**, `pnpm -r run build` clean, benchmark exit 0. | GAP-SEC-03, SEC-03 |
