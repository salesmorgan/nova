# Nova Platform — Feature Plan

> **Purpose:** the single, human-readable description of *everything Nova is meant to
> be* — what is built, what is partial, and what is not started — and, for every
> unfinished item, **how it will be built**, **how it will be used**, and **what
> plugs into it**.
>
> **Companions:** `research docs/ROADMAP_STATUS.md` (gap register + status tracker,
> authoritative for IDs/priority), `docs/NOVA_SYNTAX_SPEC.md` (language grammar),
> `docs/PERFORMANCE_BUDGET.md` (resource policy), `docs/security/*`.
>
> **Rule of truth:** if this document and the code disagree, the code wins — then fix this document.

Status legend: **Built** · **Partial** · **Not started**.
Every unfinished entry follows the same three-part shape: **Build** (approach) ·
**Use** (how a person drives it) · **Plugs in** (libs/formats/surfaces it depends on or accepts).

---

## 0. The whole goal

Nova is a **self-hosted, low-memory-first visual web development platform**: build
websites by editing **visually, by writing a small declarative language, or both**,
backed by **one shared project model** so the two views never drift. It ships
standard HTML/CSS/JS (no lock-in) and is designed to run on a **4 GB machine
without cloud**, then grow into a full creative suite (Motion, Media, Intelligence)
plus an ecosystem (components/plugins).

The bet, from the blueprint docs: *reliable visual ↔ source synchronization over a
small declarative language, a fast incremental preview, and a stable diagnostics
contract.* That foundation is built and hardened; the remaining work is **breadth,
not direction**.

---

## 1. What is built (inventory)

| Area | Status | Notes |
|---|---|---|
| Language (`.nv`): components, state, props, `{interpolation}`, `onClick`, `if`/`for`, 30 built-in elements, a11y, shorthand | **Built** | `@nova/language`, `docs/NOVA_SYNTAX_SPEC.md` |
| Compiler → sanitized HTML/CSS/JS + `__nova_reactivity` runtime | **Built** | `@nova/web-engine` |
| Incremental parse + static-subtree fragment render cache | **Built** | `GAP-PERF-01/02` |
| Studio UI: selection, palette, inspector, responsive breakpoints, motion tab, source editor, conflict panel | **Built** | served by `nova dev` |
| Studio VS Code shell: authentic menu bar (File/Edit/Selection/View/Go/Run/Terminal/Help) with submenus + command palette + editor line surgery + find/replace in files + auto-save + zoom/wrap + problems nav; `POST /__nova_api/files` write endpoint backs Save As / Replace-in-Files | **Built** | submenu items are `div[role=menuitem]` (a `<button>` inside a `<button>` breaks the HTML parser and collapsed the layout — fixed 2026-11-13, commit 5197748); exported inline scripts vm-validated by a regression test |
| Studio project switching + windowing: File > Open Folder (in-place DevServer rebind via `POST /__nova_api/open-folder` with a Save/Do not Save/Cancel guard on unsaved edits, VS Code `abstractFileDialogService` semantics), File > New Window (`?welcome=1` boots the centered Welcome screen with app instructions), terminal panel hidden by default (Terminal > New Terminal = `window.__novaOpenTerminal` open+focus, `?panel=1` forces it open) | **Built** | 2026-11-13; 16-check browser probe; kernel parity 71/71, 1762 vitest, 28/28 E2E |
| No-folder boot serves a full-page Welcome screen (`renderWelcomePageHtml`) with an Open Folder button that opens the NATIVE file explorer via `tauri-plugin-dialog` (capabilities grant `dialog:default` to the loopback server origin; plain browsers fall back to a path input); the endpoint also opens single `.nv` files (inside a project → rebind + `?file=` deep link; standalone → file-only entry mode) | **Built** | 2026-11-13; 15-check browser probe; desktop shell compiled with the plugin |
| Open Folder accepts ANY directory (plain folders bind too — Nova features still apply only to `.nv` files; the standalone-file fallback on `GET /` renders the bound entry and answers plain folders with a clear 404 instead of a 500); the last opened folder/file survives app restarts (`NOVA_RECENT_PROJECT` state file written on every switch, rebound by `tryBindRecentProject` at boot); File > Close Folder (`POST /__nova_api/close-folder`) resets state and returns to the Welcome screen; Welcome page's Open File button removed | **Built** | 2026-11-13; 14-check browser probe (plain folder, project, standalone .nv, relaunch, Close Folder); kernel parity 71/71, 1762 vitest, 28/28 E2E |
| Explorer loads any folder instantly via a VS Code-style lazy tree: `GET /__nova_api/tree?dir=` serves one directory level per request (async `fs.promises.readdir`, all file types listed, junk dirs skipped); the Explorer renders the visible level immediately and fetches children on first expand, so huge folders never block; the deep walk (quick-open palette) is async with a depth cap and runs in the background | **Built** | 2026-11-14; 14-check probe on a 600-file tree (first rows 44ms, expand lazy-loads, .txt visible + read-only); kernel parity 71/71, 28/28 E2E |
| All 48 Studio endpoints audited (122-check probe): `source` GET/POST resolve components uniformly (relative paths path-safe, stems case-insensitive across the project, 404 for unknown names — no silent entry fallback that used to load the wrong file and clobber others on save; `componentPath` round-trips through saves so any nested `.nv` opens and saves); `theme` POST validates settings shapes before persisting (a malformed theme used to brick the preview with NOVA-PROJ-3004); `routes` POST sanitizes the component name interpolated into generated source | **Built** | 2026-11-14; kernel parity 71/71, 1758 vitest, 28/28 E2E |
| No terminal windows: the release app is a GUI-subsystem binary (`windows_subsystem`), the sidecar spawns with `CREATE_NO_WINDOW`, and the separate Nova Preview window only opens when a project is bound (`hasProject` on the sidecar ready line); the no-page preview state is a styled card, and a folder with its own `index.html` previews straight from that file | **Built** | 2026-11-14; PE header verified Subsystem=2 (GUI); 6-check probe |
| Nova's editing features (parse/compile/save) apply to `.nv` files only; every other file from any tech stack opens view-only in the Studio editor (focus never unlocks it, autosave skips it, Ctrl+S toasts 'Open a .nv file first.') | **Built** | 2026-11-13; 9-check browser probe (config.json/util.ts read-only, focus does not unlock, .nv editable after switching back) |
| Source ↔ visual sync via atomic ops + conflict-safe three-way merge | **Built** | `GAP-EDT-03` |
| Live reload (SSE, DOM keyed-morph) | **Built** | preserves scroll/focus |
| Diagnostics catalog + `nova explain`/`check`/`doctor`/`diagnostics` + quick fixes | **Built** | `GAP-DIAG-01..05` |
| Motion engine (keyframes, timeline, triggers, reduced-motion) | **Built** | `GAP-MOT-01..04` |
| Forms/data binding (`model`, `onSubmit`) + routing | **Built** | Phase 5 |
| Shared client-state stores (`stores` in the manifest, value or `load`, writable by any component/route) | **Built** | F-16, `tests/stores.test.ts` |
| Runtime conditionals and repeats over loaded state (`if`/`else`, `for`), with escaped values | **Built** | GAP-APP-01, `tests/app_runtime.test.ts` |
| Component SDK surface (`defineComponent`, registry) | **Built** | `packages/project-model/src/component-sdk.ts` |
| Component SDK slots + prop defaults (`resolve()`, `data-nova-slot`) | **Built** | `component-sdk.ts` + `@nova/web-engine` expansion |
| Plugin framework + sandboxed runtime | **Built** | `@nova/plugins` (spec/validation/bridge/dispatch: the SDK derives `PluginSpec`s from runtime manifests) + `PluginHost` (worker execution, capability checks `NOVA-EXT-8002`) |
| Plugin page surface | **Built** | declarative `contributes.components` → `nova:sdk/<Name>` graph entries (declared `packages` only, opt-in); page→worker calls via `load("plugin:<pkg>.<op>")` → `POST /__nova_api/plugin/call` (`plugin:` sources exempt from `NOVA-PROJ-3006`); hot-reload SSE (`/__nova_api/plugin/hot-reload`) + the SDK sink registry both driven by asset events; plugin auto-discovery (`/__nova_api/plugins` serves the runtime + SDK views) |
| Security foundation docs + runtime safeguards | **Built** | `GAP-SEC-01/02` |
| Recovery journal / crash-safe writes | **Built** | `GAP-RT-03` |

---

## 2. Partial — started, not finished

### 2.1 Desktop shell - `GAP-PKG-01` - **DONE (both phases)**
- **Build:** Wrap the existing DevServer + Studio in **Tauri** (Rust, uses the OS **WebView2** — honours the "no second browser" rule). Run the Node DevServer as a managed **sidecar**; the Rust shell owns lifecycle, native file dialogs, auto-update (`tauri-updater`), and code-signing (MSI/MSIX on Windows).
- **Use:** install one `.msi`, launch "Nova"; the Studio window opens and the dev server starts automatically — no terminal, no browser.
- **Plugs in:** Tauri / WebView2, the current `/__nova_api/*` REST API, OS file watchers (`ReadDirectoryChangesW`), signing certificates.
- **Unblocks:** A1 ("one installer + one CLI") and is a dependency of `GAP-EXT-01` and `GAP-SEC-04`.
- **Phase 1 (done):** `apps/desktop/` - a Tauri v2 shell that starts the
  **sidecar** (`sidecar/nova-sidecar.mjs`: it starts the DevServer and
  reports the port as one line of JSON), opens the Studio in a window, and
  stops the sidecar when the app exits. The shell compiles (`cargo build` ✓).
  The API now trusts **only its own origins** (its own host and port, `http:`
  only), so another local server - or a page of the desktop shell, whose
  origin is `tauri://localhost` - can no longer use Nova's API. The desktop
  app is deliberately **not** a pnpm workspace member: its Tauri CLI would
  otherwise be installed by every `pnpm install` (in CI too).
- **Phase 2 (done):** `scripts/package-runtime.mjs` assembles a self-contained
  runtime - the Node binary, one esbuild bundle of the sidecar (with the media
  worker code) and the esbuild/sharp native payloads - into
  `apps/desktop/runtime/`, which `tauri.conf.json` ships as a resource; the
  shell prefers it over the development `node`. `scripts/build-installer.mjs`
  builds the MSI/NSIS installers and **fails closed** unless a certificate is
  configured (`NOVA_SIGN_CERT_THUMBPRINT`, or `NOVA_SIGN_PFX` through a wrapper
  that keeps the password out of the generated config); it verifies the
  signature and, when `NOVA_UPDATE_SIGNING_KEY` is present, emits a signed
  `latest.json`. `nova update` (and the sidecar's background check) verifies
  that manifest's Ed25519 signature before downloading anything, checks the
  artifact's SHA-256, and launches the installer. The shell also opens a
  separate `preview` WebviewWindow (its own origin/realm, the F-31 origin
  gate); the Studio's visual editor still reads the preview DOM through its
  embedded frame, so the DOM bridge remains the one open piece. Hosting
  `latest.json` and owning the certificate are deployment inputs, not code.

### 2.2 LSP adapter — `GAP-LSP-01` (**DONE**, shipped as `GAP-DIAG-03` in earlier mapping)
- **Built:** `nova lsp [--stdio]` speaks LSP 3.17 over stdio with **no external deps** (hand-rolled JSON-RPC framing, not `vscode-languageserver`); reuses `@nova/language` (parse/diagnostics) and `@nova/diagnostics` (codes/quick-fix → LSP `WorkspaceEdit`); `editors/vscode/` is now a real Node extension (`src/protocol.ts` client + `src/extension.ts` wiring: diagnostics, quick fixes, hover, completion, go-to-definition) packaged in `nova-tools-1.0.0.vsix`. Verified by unit + real-stdio tests; the in-host extension run is compile-verified only.
- **Original build note:** add `nova lsp` (stdio JSON-RPC) using **`vscode-languageserver`**; reuse `@nova/language` (parse/diagnostics) and `@nova/diagnostics` (codes/quick-fix); wire the existing `CodeAction`s to LSP code actions; flesh out `editors/vscode/` into a real extension.
- **Use:** open a `.nv` file in VS Code (or Neovim/Zed) → live squiggles, hovers, "Fix all", go-to-component.
- **Plugs in:** `vscode-languageserver`, `vscode-languageserver-textdocument`, the existing TextMate grammar, any LSP-capable editor.

> **Completed since this plan was written:** §2.3 (SDK slots + prop defaults) is
> done — see the built table in §1. The renderer's `componentResolver` now
> receives the instantiation (`{ attributes, children }`) and may return either
> an `ElementNode` or a `ComponentResolution` (`{ root, props?, slots? }`);
> `data-nova-slot="<name>"` marks a slot outlet (default slot = enclosed
> children); declared prop `default`s merge into the interpolation scope.
> Backward compatible: a plain `(name) => ElementNode` resolver still works, and
> default-slot filling is engine-generic.

---

## 3. Not started

### 3.1 `GAP-RT-01` — Worker isolation + job scheduler — **DONE** (Phases A–C + the shared media engine)
- **Build:** a **`worker_threads`** pool (`child_process` only where a native binary is required, e.g. FFmpeg) with bounded concurrency from `BoundedTaskQueue`, `CancellationToken` to kill stale jobs on keystroke, and progress messages. Parse/compile/media move off the UI thread.
- **Use:** invisible — typing stays at 60 FPS while a large project re-parses or an image batch processes; a status bar shows job progress and a cancel action.
- **Plugs in:** `worker_threads`, `@nova/core` queues, `Comlink`-style RPC, the existing pipeline.
- **Phase A (done):** `WorkerPool` in `@nova/core` — bounded pool (default 1 worker, `maxQueue`, optional `idleTimeoutMs`), lazy spawn, FIFO queue, per-job `CancellationToken` (kills the in-flight worker and respawns capacity), per-job/deferred timeout (`WorkerTimeoutError`), worker-crash recycle, `onProgress` forwarding, `stats`/`whenIdle`/`destroy`, and a documented message protocol. 14 tests in `tests/worker_pool.test.ts`.
- **Phase B (done):** Nova analysis moved off the server thread — `analyzeDocument` (single pure parse+diagnostics core in `@nova/web-engine`), `analysis.worker.ts` (worker entry speaking the `WorkerPool` protocol), and `AnalysisScheduler` (auto-spawns one analysis worker when the compiled `dist/analysis.worker.js` ships next to the module; transparent inline fallback on any worker-infrastructure failure, bounded queue, 10 s per-job timeout, 15 s idle reaper). DevServer exposes `POST /__nova_api/analyze` (`{ text }` → diagnostics/component name/parseMs/`mode`, 400 on non-string, 413 over 2 MB) and augments `/__nova_api/status` with `analysis` stats (`mode`, queue/worker/completed/lastParseMs); the server disposes the pool on stop. Studio source editor performs debounced (300 ms) live analysis against `/analyze` and reuses the existing diagnostics badge. Unit tests use inline/broken-worker-script matrices; the real worker path is exercised from compiled `dist` (`tests/rt01_phase_b.test.ts`, 8 tests; skipped where dist is absent).
- **Phase C (done — the project pipeline off the main thread):** measured first: for a 60-component project the *render* is 0.1 ms while parse+graph+compile is ~65 ms, so the whole pipeline was moved, not just the render. `src/pipeline.worker.ts` is a **child-process** entry (newline-delimited JSON over stdin/stdout) that requires the *same compiled `@nova/web-engine` module* the server uses — one implementation, no copied pipeline — and returns a JSON projection (html, diagnostics, entryRoot, component roots, entryState). `PipelineScheduler` owns a long-lived worker: one job at a time; a newer revision supersedes the running job (kill + abandon, older callers answered by the newer job — the same coalescing contract as `ProjectPipeline.executeAsync`); explicit cancellation rejects pending callers; any worker failure falls back to an in-process run, so correctness never depends on the worker existing. The DevServer preview path runs through it (a superseded/cancelled job serves the last good preview with a warning rather than failing), `GET /__nova_api/jobs` and `/__nova_api/status` expose pipeline stats (mode, running/queued, completed/failed/cancelled, lastMs, worker RSS), and the Studio status bar gained a pipeline badge (idle / compiling / queued). Because the worker is a separate process, its caches sit outside the 100 MB DevServer core budget — and its RSS is reported separately by the benchmark rather than hidden (core 73.23 MB + worker 59 MB). Tests: `tests/rt01_phase_c.test.ts` (9). **Phase C (complete):** the last blocking hot path - the asset index (measured 368 ms for 300 assets, re-hashed on every /__nova_api/assets request) - now runs in an AssetIndexScheduler worker and is served **stale-while-revalidate** (stale/
efreshing flags in the response; the cache is invalidated on import/remove). The memory governor (RT-02) is done too.
- **Phase D (done — one media engine, one governor):** every media operation
  used to build its **own** engine, so each one had its own concurrency budget
  and its own (empty) cache: two simultaneous operations meant twice the
  budget, and an identical job was never served from the cache. There is now
  **one** engine for the server: a `RoutedBackend` sends the image jobs to the
  worker thread and the video jobs to the FFmpeg child process, but they share
  the engine's single governor (one concurrency + memory budget) and one
  content-hash cache — exactly the "one governor" rule of the media design.
  The backends are created lazily, so a missing native codec only affects the
  image jobs. The DevServer creates the engine on the first media job, hands
  it to every media call, reports its stats on `/__nova_api/status`, drops its
  cache when the memory governor asks for it, and releases it (worker +
  processes) when the server stops.

### 3.2 `GAP-RT-02` — Graceful degradation
- **Build:** a memory governor sampling RSS / `os.freemem()` that, at thresholds, evicts caches (via `BoundedLRUCache` hooks), drops to one worker, pauses indexing, and suspends inactive preview tabs — never touching source files.
- **Use:** on an 8 GB laptop under load, Nova thins background work instead of swapping; a subtle "reduced mode" indicator appears.
- **Plugs in:** `@nova/core` caches, the RT-01 scheduler, `process.memoryUsage()`.
- **Status: done.** `MemoryGovernor` (`@nova/core`) samples RSS + free system memory, escalates `normal → reduced → critical` and recovers with hysteresis (no flapping). It only ever calls *registered reducers*, and those reducers are cache/worker operations by construction — **source files are structurally out of reach**. `BoundedLRUCache` gained an `onEvict` observer and `trim(targetBytes)`. The DevServer registers four reducers (render-fragment cache, parse cache — halved in reduced mode, dropped in critical; pipeline worker and analysis worker — released so the next job respawns them), polls every 2 s, and reports the snapshot on `/__nova_api/status`; the Studio status bar shows a memory badge (normal / reduced / critical + MB released). Next: pause indexing and suspend inactive preview tabs when several previews are open.

### 3.3 `GAP-AST-01` — Asset manager
- **Build:** scan the project (`fast-glob` + `chokidar`), hash files, parse `.nv` for references, and build an asset index with used/unused status and safe-delete warnings.
- **Use:** `nova assets list --unused`; a Studio asset panel; deleting a referenced asset warns first.
- **Plugs in:** images/video/audio/fonts, the manifest, the project graph, drag-drop import.
- **Phase A (done):** `@nova/assets` — `scanAssets` index (SHA-256 hash, kind
  classification, conservative `.nv` reference tracking), `findUnusedAssets` /
  `findDuplicates`, dedupe-by-content `importAsset` (atomic write, traversal-safe),
  `removeAsset` (refuses referenced unless forced). Wired to
  `GET /__nova_api/assets` (+ `POST /assets/import` and `/assets/remove`),
  the **Studio asset panel** (list with unused/duplicate badges, insert,
  remove, import files / drag-drop), and the **`nova assets` CLI**
  (`list --unused --duplicates --json`, `import`, `remove --force`).
  Next: `chokidar` watch mode (kept dependency-free for now).

**Shared foundation for MED-01..03 — the MediaEngine.** Media work is two
different kinds of job, so the engine has **two backends behind one scheduler**:

| Job kind | Backend | Examples |
|---|---|---|
| Pure JS / WASM / native-addon-in-thread | **`WorkerPool`** (`worker_threads`, GAP-RT-01) | SVG optimize/trace, LQIP/ThumbHash, hashing, `sharp` (libvips) resizes/encodes, eye-dropper |
| Codec / native binary | **`child_process.spawn`** (arg-array, never a shell string) | FFmpeg/ffprobe, HLS/DASH packaging |

Rules (non-negotiable):
- **One governor.** A single concurrency + memory budget shared across both
  backends, so Nova never runs N encodes *and* M workers at once. Respects the
  100 MB DevServer budget (`@nova/core` `PERFORMANCE_LIMITS`).
- **Content-hash cache.** Every derived asset is addressed by the hash of
  `(source bytes + operation + params)`; unchanged inputs are never reprocessed.
- **Cancellable + progress.** Long jobs report progress (worker messages /
  FFmpeg stderr) and abort on demand (terminate worker / kill process).
- **Depend on external binaries gracefully.** `ffmpeg`/`ffprobe` are probed at
  startup; missing → a clear diagnostic, job disabled, everything else works.
- **Originals are immutable.** Nova never overwrites a source asset; outputs
  live beside it in a git-ignored cache and are referenced from `.nv`.

### 3.4 `GAP-MED-01` — Image pipeline
- **Build:** **`sharp`** (libvips) inside the worker backend. For each source
  emit a **format ladder** + **responsive variants** (1×/2× per breakpoint) with
  hash-addressed names, plus a cheap **placeholder**; keep originals untouched.
- **Format ladder (best quality-per-byte → best compatibility):**

  | Asset | Primary (best output) | Encoder | Fallback chain |
  |---|---|---|---|
  | Logo / icon / line-art / 2-color | **SVG** (source of truth) | **SVGO** | WebP-lossless → PNG-8 |
  | Flat art that is only raster | **trace → SVG** | **VTracer** (potrace fallback) | WebP-lossless |
  | Photo / complex | **AVIF** | SVT-AV1 (fast) / libaom | WebP → JPEG |
  | Line-art that stays raster | **WebP lossless** | cwebp | PNG |
  | Short animation | **animated WebP** | cwebp | animated AVIF → GIF (last resort) |

  Serve via `<picture>` (AVIF → WebP → JPEG) so the device picks.
- **Tracing caveat:** only vectorize flat/limited-palette art; never trace
  photos. Surface this in the UI ("best for logos/line-art").
- **Placeholders (UX):** LQIP blur (≈24px, inline data-URI) or ThumbHash, plus
  dominant colour; always emit intrinsic `width`/`height` to avoid layout shift.
- **Settings:** resize with a high-quality filter (lanczos); convert to sRGB
  when the profile is ambiguous; strip metadata. AVIF at reduced effort for
  above-the-fold, full effort at build time.
- **Use:** drop a photo → variants + `<picture>` markup are generated and `.nv`
  updates; `nova build --optimize-assets` regenerates from the cache as needed.
- **Plugs in:** `sharp`/libvips, VTracer (WASM), SVGO, the asset manager (AST-01),
  the `image` element, the MediaEngine governor.
- **Phase A (done):** `@nova/media` `MediaEngine` + `Governor` + `MediaCache` +
  `WorkerJobBackend`, with a codec-free raw-RGBA `image.downscale` reference
  worker (`createRawImageEngine`).
- **Phase B (done — image ladder):** a real codec worker
  (`packages/media/worker-code/image-worker.js`, plain CommonJS started as a
  **file** so its `require("sharp")` resolves against this package) implementing
  `image.ladder` (AVIF/WebP/JPEG/PNG across widths → per-format base64 ladder +
  `srcset` strings + a ready-to-paste `<picture>` element), `image.optimize`,
  `image.trace` (raster → SVG via `@neplex/vectorizer`) and `image.optimize-svg`
  (SVGO). The ladder also reports the **LQIP blur placeholder**, the
  **dominant colour** and the intrinsic size, and can emit **1×/2× (retina)**
  variants. `generateImageLadder()` (in `@nova/web-engine`) stores the variants
  under `assets/images/` with **hash-addressed names** (`hero-320w.webp`) and
  returns the per-format `srcset` plus the `<picture>` markup. CLI:
  `nova media ladder <image> [--widths] [--formats] [--quality] [--retina]
  [--json]`. New deps: `sharp` (libvips), `@neplex/vectorizer` (NAPI/WASM
  tracer; the npm `vtracer` package was rejected after inspection — it is a
  *remote tracing-server client*, not a raster→SVG tracer), `svgo`. Missing codecs are
  detected up front (`findMissingImageCodecs()` / `MediaCodecsUnavailableError`) and
  reported as an actionable configuration error instead of a raw module error. Next:
  LQIP/ThumbHash placeholders in the Studio, `nova build --optimize-assets`
  regeneration from the cache, and a live "optimize image" action.

### 3.5 `GAP-MED-02` — Video transcode / trim
- **Build:** FFmpeg driven through the `ProcessJobBackend` (argument
  arrays, never shell strings): poster frame extraction, trim, crop, convert
  and lossless `-c copy` repackaging. Jobs run through the
  MediaEngine governor, so they share one concurrency/memory budget with the
  image pipeline.
- **Use:** right-click a video in the Studio to take a poster frame, trim,
  crop or convert it; the result is stored as a project asset. The Studio
  media dialog reports progress and can be cancelled.
- **Plugs in:** FFmpeg on `PATH`, the asset manager (AST-01), the
  MediaEngine governor, the Studio media menu.
- **Phase A (done):** `ProcessJobBackend` + `createFfmpegPlanner`
  with poster/transcode/crop/convert/`-c copy`, wired to REST
  (`/__nova_api/media/extract-frame|trim|crop|convert`) and the Studio
  right-click menu.
- **Phase B (done — adaptive streaming + sprite sheets):** the planner can
  now emit **many** files instead of one (`ProcessJobPlan.outputDir`, the
  `MediaOutput.files` map), which is what an adaptive stream is. A new
  `video.adaptive` job packages a video as **HLS** (`master.m3u8` + one
  playlist per rendition + fMP4 segments) or **DASH** (`manifest.mpd` +
  CMAF chunks); `probeMedia()` (ffprobe) reports whether the source has an
  audio track, because the variant map refers to the audio streams by index,
  and how wide it is, because a rendition wider than the source would only
  upscale it. The renditions are encoded in one FFmpeg run (`filter_complex`
  split + scale) and the whole tree is stored as **one asset directory**
  (`importAssetSet`), because the playlists refer to the init segments and
  the media segments by name. CLI: `nova media hls|dash <video>` (and
  `POST /__nova_api/media/adaptive`). A new `video.sprite` job builds a
  **hover-preview sprite sheet** (`nova media sprite <video>`): a grid of
  frames in one image, so a hover steps through the video by moving the
  background position.
- **FFmpeg via process backend:** spawn with an argument array
  (never shell strings), progress parsed from stderr, cancellable, timeout-bounded.
- **One trap worth remembering:** FFmpeg writes the fMP4 init segment
  relative to its **working directory**, not to the playlist, and the
  playlist refers to it by name. Without running the process *inside* the
  output directory, the init file lands in the directory the CLI was
  started from - in the user's project - and the playlist points at a file
  that is not there.
- **Task → best pick:**

  | Task | Best pick | Encoder | Notes |
  |---|---|---|---|
  | Transcode | **AV1** (quality→size) → **H.264** (compat) + **VP9/WebM** | SVT-AV1 / x264 / libvpx-vp9 | AV1 when the device supports it; H.264 baseline always |
  | Fast encode | **hardware** | NVENC / QSV / VAAPI / VideoToolbox (`-hwaccel`) | 5–20× faster, slightly larger |
  | Trim | `-ss` before `-i` + **`-c copy`** when keyframes align | — | re-encode only for frame-accurate cuts |
  | Repackage | **`-c copy`** | — | container change, zero quality loss |
  | Progressive play | MP4 + **`-movflags +faststart`** | x264/AV1 | starts before full download |
  | Adaptive | **HLS (CMAF/fMP4)**, DASH for Android | FFmpeg | renditions 1080/720/480/360 + master playlist; **LL-HLS** for sub-second |
  | Short loop | **animated WebP** → animated AVIF → GIF | cwebp / avifenc | mute, low-res, 2–6 s |
  | Instant UX | **poster frame** (+ sprite / hover preview) | FFmpeg `-vf fps,scale` | shows before playback |

- **Quality-per-bit + latency winner:** AV1 in **CMAF/fMP4 HLS** with an H.264
  fallback. **Compatibility winner:** MP4/H.264 `+faststart`.
- **Note:** video cannot become SVG (raster time-sequence). "Another form" means
  transcode/repackage, HLS/DASH, animated WebP/AVIF, or poster/sprite frames.
- **Use:** `nova media video hero.mp4 --preset web`; in the Studio trim in/out,
  choose a preset/rendition set, and insert `<video>`.
- **Plugs in:** the FFmpeg binary, MP4/WebM/MOV inputs, the `video` element, the
  RT-01 worker/process scheduler, the asset manager.
- **Phase A (done):** `@nova/media` `ProcessJobBackend` (arg-array `spawn`,
  stderr→progress, kill/timeout, `env`) + `createFfmpegPlanner` (`video.poster`,
  `video.transcode`, extended with `-ss`/`-t` trim + `crop`/`scale` filters +
  lossless `copy: true` (`-c copy -avoid_negative_ts make_zero`)) +
  `createFfmpegEngine`. **Wired to the workspace:** `@nova/web-engine`
  `extractFrameToAsset` + `processMediaToAsset` and REST endpoints
  `POST /__nova_api/media/extract-frame` (paused pixel → image) and
  `/trim` `/crop` `/convert` (transcode → `assets/media/<stem>-{trim|repack|crop|converted}.{mp4|webm}`;
  `/trim` accepts `{ copy: true }` for a lossless repackage),
  all stored via `@nova/assets` (dedup + atomic). **Studio UX (done):**
  right-click a media node → context menu (Extract frame as image @ Ns /
  Trim / Crop / Convert… / Duplicate / Delete / Copy ID) and a modal
  trim/crop/convert dialog with a `<video>` preview; results are inserted after
  the source node through the operation/undo API. `GET /assets/*` serves the
  project asset files, and the **Assets panel** (see AST-01) inserts/removes
  media assets. Endpoint/planner tests are FFmpeg-guarded (`hasFfmpeg()` +
  `describe.skip`). Next: `-hwaccel` presets, HLS/DASH packaging, sprite sheets,
  and a `nova media` CLI.

### 3.6 `GAP-MED-03` — Background removal
- **Build:** an **ONNX model adapter** (`onnxruntime-node` with U²-Net/RMBG, or
  `@imgly/background-removal-node`) on the **worker backend**; outputs
  transparent PNG/WebP through the MED-01 ladder; original always restorable.
- **Use:** right-click an image → "Remove background"; the result becomes a new
  asset (never overwrites the source).
- **Plugs in:** `onnxruntime-node`, MED-01, the MediaEngine governor, the asset
  manager.

### 3.7 `GAP-AI-01` — AI editing (structured operations) — **IMPORTANT, planned for a future update**

> Deliberately deferred, not dropped: this is one of the platform's flagship
> differentiators and stays at the top of the backlog. It plugs into the
> already-shipped document journal (§5d) and diagnostics with no rework.

- **Build:** provider adapters (OpenAI / Anthropic / Ollama / llama.cpp) that **only emit your atomic operations**: prompt → JSON op list → validate against the schema → render a diff → accept/reject/rollback. The core works offline with a deterministic fallback.
- **Use:** "Make this a pricing page" → Nova proposes operations → review the diff → apply; every change is undoable.
- **Plugs in:** the operations engine, `@nova/diagnostics` (validation), any LLM provider, local Ollama.

### 3.8 `GAP-AI-02` — Text-to-video — **IMPORTANT, planned for a future update**

> Deliberately deferred, not dropped: it reuses AI-01's job-queue
> infrastructure and MED-02, so it is a thin orchestration layer on shipped
> parts. Kept as an important roadmap item.

- **Build:** orchestrate an external generator (Replicate/Runway/Pika) or local (ComfyUI + AnimateDiff/SVD), then hand the result to MED-02 for transcode/compress, then insert as an asset; job queue + progress.
- **Use:** "8-second looping hero video of clouds" → job → preview → insert.
- **Plugs in:** provider APIs, MED-02, the asset manager, AI-01's job infrastructure.

### 3.9 `GAP-EXT-01` — Package manager + plugin permission API — **Phase 1 done (the package manager; no execution yet)**
- **Build:** `nova add @scope/pkg` against the npm/pnpm registry with a manifest + lockfile; plugins declare **capabilities** (filesystem/network scopes) that the user approves; execute plugins sandboxed (worker/isolate) with permission checks on every privileged call; provide an author publish flow.
- **Use:** `nova add @nova/charts`; on install, Nova shows "this plugin wants filesystem access to `./src`" → approve/deny.
- **Plugs in:** the npm registry protocol, the component SDK, `SEC-04`, `vm`/worker isolation or WASM.
- **Depends on:** `GAP-PKG-01`.
- **Phase 1 (done — the package manager, install only):** `nova add <package>`
  installs a package into the project and records it in the project manifest (a new
  `packages` section). The install is **planned** as the commands of the package
  manager, like the deploy adapters — the registry protocol, the lockfile and the
  integrity hashes come from the tool that already speaks them. Two rules are not
  optional: the install always runs with **`--ignore-scripts`** (PERM-2: Nova must
  not run untrusted install scripts) and with **`--config.ignore-workspace=true`**
  (without it, an install in a project that happens to sit inside a pnpm
  workspace is applied to the **workspace root**). The project also gets a
  `package.json` if it has none - without one the package manager walks up and
  installs into the surrounding workspace. `nova packages list` shows what the
  project depends on (with the installed version) and `nova packages remove
  <package>` takes it away again. A package that cannot be resolved is reported
  as **`NOVA-EXT-8001`** — the code that was reserved when DIAG-07 audited the
  catalog.
- **Phase 2 (the permission model — done):** the capability manifest, the
  approval store (`nova.toml` grants) and the sandboxed bridge. A plugin runs
  in a **worker**; every privileged call (`fs.read`, `network.fetch`) is checked
  against the approved capabilities (`NOVA-EXT-8002` when refused), and a read
  stays inside the project whatever the grant says. The page and the worker
  meet at `POST /__nova_api/plugin/call` and the `load("plugin:<pkg>.<op>")`
  data-source scheme; declarative `contributes.components` register into the
  project graph as `nova:sdk/<Name>` entries for the declared packages.

### 3.11 `GAP-APP-01` — The app layer (data, forms, API calls) — **Phase 1 done**
- **Build:** let a compiled page call an API of its own: a state declares a
  data source, the templates resolve a path into it, and a form posts its
  fields as JSON.
- **Use:** `state orders = load("/api/orders")` — the runtime fetches it and
  keeps the state as `{ loading, data, error }`; `{orders.data.total}` in a
  template resolves into it; a form with an `action` posts to it and the
  response lands in the state named by its `result` attribute.
- **Plugs in:** the project's own API — the database, the sessions and the
  secrets stay in the backend; Nova only ever talks to the API.
- **The full landscape:** what a modern frontend stack does, what Nova has
  and what is still missing, is in
  [`docs/FRONTEND_ROADMAP.md`](./FRONTEND_ROADMAP.md) (rendering, data,
  auth, design systems, media, motion, 3D) and
  [`docs/FRONTEND_FUTURE_UPDATES.md`](./FRONTEND_FUTURE_UPDATES.md) (the
  tooling and operations layer, and the AI/MCP layer).
- **Phase 1 (done):** the content security policy is **configurable per
  project** (`settings.csp.connectSrc`/`imgSrc`/`mediaSrc`/`fontSrc`) — the
  default stays strict, and only the declared origins are added. Without it a
  Nova page could not call an API at all, which made the whole scenario
  impossible. The language accepts a data source, the runtime fetches it and
  keeps `{ loading, data, error }`, the templates resolve a path, and a form
  posts JSON to its action.
- **Phase 2 (the real gap):** the `if` and the `for` are evaluated at
  **build** time — the reactivity is limited to text and attribute bindings —
  so a loading or error state cannot be shown and a list of fetched rows
  cannot be rendered. Both need the compiler to emit the branches and the loop
  body as templates that the runtime instantiates when the state changes.

### 3.10 `GAP-DEP-01` — Deployment / publish workflows — **DONE**
- **Build:** take the static `export` output and push it to targets via provider adapters - Vercel / Netlify / Cloudflare Pages / GitHub Pages / S3 - plus generic rsync; env-specific config, versioned releases, one-click rollback.
- **Use:** `nova deploy --target vercel --prod`; a Studio "Publish" button; a rollback list.
- **Plugs in:** provider CLIs/APIs, `nova export`, env config files, CI.
- **Status: done.** `nova deploy` exports the project to a static site, applies
  the environment's configuration, publishes it through a **target adapter**
  and records the release. The adapters do not implement a provider API: they
  plan the commands of the provider's own CLI (`vercel`, `netlify`,
  `wrangler`, `aws`, `rsync`, `git`) - the credentials and the network stay
  in the provider's tool, exactly like the media pipeline drives FFmpeg
  instead of implementing it. Planning the commands separately also makes
  every adapter testable without an account. The commands run **without a
  shell**, so nothing from the environment configuration can be interpreted
  as a command. The environments live in `nova.deploy.toml`
  (`[environments.<name>.vars]` and `[environments.<name>.target]`); the
  variables replace the `{{VAR}}` placeholders in the exported HTML and are
  injected as `window.__NOVA_ENV__`. Every release is recorded in
  `.nova/deployments.json` **together with its artifact**, so
  `nova deploy rollback <id>` republishes exactly what was published before
  (it does not rebuild the project). `nova deploy list` shows the releases.
  A `local` target copies the site into a directory - it needs no external
  tool, and it makes the whole flow testable.

### 3.11 `GAP-DIAG-06` — Suppressions (`nova.toml`) (**DONE**)
- **Build:** parse `nova.toml` with a TOML library: per-code severity overrides + expiring suppressions; **fatal security/integrity codes are non-suppressible**; expired suppressions resurface as diagnostics.
- **Use:** `[diagnostics] "NOVA-LANG-2006" = "off"`.
- **Plugs in:** `@nova/diagnostics` catalog, CLI `check`/`diagnostics`, CI.
- **Status: done.** `nova.toml` suppressions (per-code severity overrides + expiring
  suppressions; fatal security/integrity codes are non-suppressible, expired
  suppressions resurface as `NOVA-PROJ-3005`) are parsed with `smol-toml` and
  applied by `nova check` / `nova diagnostics`.

### 3.12 `GAP-DIAG-07` — Emit real codes from real producers (**DONE**)
- **Build:** wire each area's diagnostics to its owning subsystem — `SYNC_*` (merge/watch), `EXT_*` (plugins), `MEDIA_*` (media), remaining `SYS_*`/`RUN_*` — replacing ad-hoc strings.
- **Use:** every error seen is catalogued, so `nova explain`/`nova fix` work uniformly.
- **Plugs in:** all packages; no new UI, just consistency.
- **Status: done.** Every catalogued code now has a real producer (or is
  explicitly marked `reserved` while its subsystem is still to be built):
  SYNC-4002/4003/4004 (source sync), PROJ-3002 (missing asset), LANG-2001
  (unknown component), RUN-6002 (missing resource), BUILD-5001/5003,
  MEDIA-7001/7002 and SYS-9901 (worker crash). A guard test fails if a code
  has neither a producer nor the reserved marker.

### 3.13 `GAP-SEC-03` — Dependency/secret scanning in the dev workflow
- **Build:** CI steps + a `nova audit` wrapper: `osv-scanner`/`npm audit` for dependencies, `gitleaks`/`trufflehog` for secrets; a handling policy; never log secrets.
- **Use:** `nova audit` locally / in CI fails the build on high-severity findings.
- **Plugs in:** osv-scanner, npm audit, gitleaks, GitHub Actions.

### 3.14 `GAP-SEC-04` — Preview isolation model
- **Build:** render the preview inside a **sandboxed iframe** with a strict CSP, no privileged APIs, and enforced `postMessage` origin checks (some already exist); document and enforce the boundary.
- **Use:** preview untrusted / AI / plugin code without it reaching your filesystem or network.
- **Plugs in:** iframe `sandbox`/CSP, the existing origin checks; prerequisite for EXT-01.
- **Depends on:** `GAP-PKG-01`.

---

## 4. Proposed build order (least risk → most value)

**The current order (agreed 2026-10-20).** Everything that finishes the
foundation comes first; the platform bets come last; the proof comes after
that.

1. ~~**SDK slots/defaults**~~ (done), ~~**LSP**~~ (done — `nova lsp` + the VS
   Code extension, `GAP-LSP-01`), ~~**DIAG-06/07**~~ (done), ~~**SEC-03**~~
   (done — `nova security` + CI), ~~**AST-01**~~ (done), ~~**MED-01**~~ (done).
2. **`MED-02` remainder** — HLS/DASH packaging and sprite sheets. The last
   media gap; it needs the planner to emit many outputs instead of one.
3. **`RT-01` remainder** — the media jobs run through the same scheduler and
   governor as the rest of the pipeline.
4. **`SEC-04`** — the preview isolation model: documented and enforced now,
   with the parts that need an OS webview landing with `PKG-01`.
5. **`DEP-01`** — deployment and publish workflows: static export, host
   targets, environment-specific config, versioned releases, rollback.
6. **The platform bets (last):** **`PKG-01`** (desktop shell) → **`EXT-01`**
   (package manager and plugin permissions, which needs the shell) →
   **`AI-01`** → **`AI-02`**, and **`MED-03`** (background removal).
7. **Then build a real piece of software with Nova** — the foundation is only
   proven by what it can produce.

Two invariants apply to all of the above:
- **Heavy work runs off-process and on demand** so the core memory budget
  (`docs/PERFORMANCE_BUDGET.md`, single source of truth `@nova/core` `PERFORMANCE_LIMITS`) holds.
- **Every mutation is an atomic, undoable operation.**




