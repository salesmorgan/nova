# The frontend stack - everything we have to build, in one file

This is the **one list**. It merges `FRONTEND_ROADMAP.md` (areas 1-7),
`FRONTEND_FUTURE_UPDATES.md` (areas 8-9) and the gap register
(`research docs/ROADMAP_STATUS.md`) into a single backlog, so nothing is
scattered across three documents any more.

**The goal is not "a framework" - it is a real frontend.** Every item below
exists because a production app needs it, and because a user should be able
to build a real product in Nova and not in a framework next to Nova.

## The status legend

| Mark | Meaning |
|---|---|
| ✅ | shipped and covered by a test |
| 🔨 | in flight right now |
| ⬜ | not started |
| ⚠️ | partly there, with a known hole |

---

## The complete backlog

### 1. Rendering and the core loop

| # | Feature | Status |
|---|---|---|
| F-01 | A compiled declarative language, no VDOM | ✅ |
| F-02 | Client-side routes with pushState, no reload | ✅ |
| F-03 | Route layouts (`routeLayouts` + `data_nova_slot`) | ✅ |
| F-04 | A dev server with SSE + keyed-morph reload | ✅ |
| F-05 | A typed language (the manifest, the catalog) | ✅ |
| F-06 | **A component kit** - the components as *first-class elements*, not copy-paste snippets. **Done:** `card`, `field`, `stat`, `badge` (structural), `dialog` (behaviour), and the table's `sort`/`filter` (state-key driven, header click, `aria-sort`, no rebuild) | ✅ |
| F-07 | Route-level code splitting - the compiler knows the route graph | ✅ |
| F-08 | Chunked assets and a manifest - the deploy uploads the hashed chunks | ✅ |
| F-09 | A linter and a formatter for ``.nv`` (the serializer exists) | [DONE] `nova fmt` (--check, idempotent, never writes unparseable files) + `nova lint` (--max-warnings; parse + a11y + tree depth NOVA-LANG-2009, duplicate attribute NOVA-LANG-2010, unknown element NOVA-LANG-2011). Covered by `tests/cli_fmt.test.ts` and `tests/lang_lint.test.ts`. |
| F-10 | Server rendering / SSG / ISR - today the export is static only | [DONE] v1-v4 shipped: content-addressed ISR cache (`.nova/cache/export/<key16>`, key = sha256 of sorted source file list with content hashing ≤512KB), unchanged sources replay the previous build (`PipelineResult.cached: true` + `[ISR]` line, invalidated by any added/removed/changed file), `nova serve --revalidate <sec>` prod static server (ETag/304, sound headers, MIME incl. glb/gltf/ktx2/wasm/fonts, stale-while-revalidate serves instantly then fires one coalesced incremental rebuild). **v2: per-route revalidation windows** - `nova serve --revalidate "/blog/=15"` (repeatable; prefix or glob `*` patterns, longest match wins, site-wide number as fallback); folder-style routes revalidate against the resolved file's mtime, not the directory's. **v3: per-fragment/per-route compile reuse** - each route fragment is keyed by its real inputs (own file contentHash + all shared parsed sources + bridge flag; sibling route files excluded), `ProjectPipeline.runAsync` reuses a cached fragment whose key still matches (`PipelineResult.routeFragmentInputs` with `key/html/reused`), the ISR record persists `fragments.json` and rides the keys into the next incremental recompile, so a one-page edit recompiles one route instead of every route (`[ISR] N/M route fragments reused` log). Rendered bytes are identical to a fresh render (key = sha256, no wall clock; `tests/route_isr.test.ts` 5). Streaming SSR shipped as v4 (see F-11). |
| F-11 | Streaming, partial hydration, islands | [DONE] v1-v4 shipped: per-island hydration strategies (`hydration="idle|visible"` on widgets, unknown → eager; model/scene mounts default `visible` via `data-nova-widget-hydration`), runtime schedules `visible` with IntersectionObserver (rootMargin 0px 0px 10% 0px) and `idle` with requestIdleCallback (setTimeout 300 fallback), eager stays immediate wake. **v2: streaming delivery** - ProdServer serves every response as a genuine disk stream (`createReadStream` pipe, not a pre-read buffer), so the browser gets the first bytes (the page head) before the whole file lands; etags derive from size+mtime+path. **v3: the compile-side half (streaming SSR)** - `nova serve --ssr '/pattern'` (repeatable, glob with `*`): matching URLs are computed at request time (`renderSsrPage`: the full pipeline run + island bundling through one shared `bundlePageIslands` helper that the dev preview also uses - no fork), then streamed to the visitor in chunks (head first, event-loop yielding between writes, no content-length, chunked transfer). SSR routes take precedence over static files, concurrent requests to the same path share one render request coalescing, fresh compile answers return live etags and 304 semantics, and render failures are 500s. Relationship to ISR: static+`revalidate` is the default serving mode; `--ssr` is opt-in per route for pages that must never lag a source change. Range covered by `tests/ssr_serve.test.ts` (6) - compute/coalesce/304/500/precedence/renderSsrPage; **v4 (shipped): out-of-order streaming SSR** - SSR rules carry a `stream` render (`streamSsrResponse`): the pipeline's route pass is split into a synchronous plans pass, `onShell(html)` fires first (shell = page + `window.__nova_routes` registry + the client shim, no inline templates), then every route fragment renders concurrently and `onFragment(route, html, info)` fires in completion order; the ProdServer streams those chunks progressively (headers on first chunk, no content-length, no etag, mid-stream failure destroys the connection, pre-shell failure is a 500, HEAD supported), the CLI `--ssr` mapping wires `stream` for every pattern (`render` stays as back-compat), and `renderSsrPage` now resolves the per-URL entry. Covered by `tests/ssr_stream.test.ts` (6): shell-first ordering, per-URL entry, route-less shell-only, byte ordering + HEAD on ProdServer, pre-shell 500. |

### 2. State and data

| # | Feature | Status |
|---|---|---|
| F-12 | A server-state cache - dedup by URL, stale-while-revalidate, GC | ✅ |
| F-13 | Cancellation - an `AbortController` per request | ✅ |
| F-14 | Retry with a backoff, and a timeout (a 4xx is not retried) | ✅ |
| F-15 | An error boundary - `nova:runtime-error`, one failing widget does not take the page down | ✅ |
| F-16 | **A shared client-state store** - `stores` in the manifest, readable and writable by every component and route, with a `load` source that keeps `{ loading, data, error }`; component state shadows a store of the same name | ✅ |
| F-17 | **Form state and validation** - `form(validate: "errors")` runs custom validation on submit and on `input`/`change`, blocks an invalid submit, focuses the first invalid field, exposes `aria-invalid`/`data-nova-invalid`, and dispatches `nova:form-invalid`/`nova:form-valid` | ✅ |
| F-18 | **Optimistic updates** - `optimistic(key, value, "url")` changes state first, POSTs JSON, and rolls back on a refusal with `nova:optimistic-commit`/`nova:optimistic-rollback`; a form's `optimistic` attribute applies the same contract | ✅ |
| F-19 | Response validation - the types are compile-time only, the backend can change shape | ✅ |
| F-20 | **Pagination** - client-side page controls and a `loadMore(state, "url?cursor={cursor}")` action that appends the next page | ✅ |
| F-21 | Real-time - an SSE connection whose events invalidate the affected queries | ✅ |
| F-22 | Offline and queued writes | ✅ |
| F-23 | **Tables** - sort, filter, paginate; loop-generated rows compile into a `<tbody>`, not a `<div>` | ✅ |
| F-24 | Virtualization - a long list without a long DOM | ✅ |
| F-25 | A shared type contract - a generated client from the backend's OpenAPI | ✅ |

### 3. Auth, security and privacy

| # | Feature | Status |
|---|---|---|
| F-26 | A configurable CSP, per project | ✅ |
| F-27 | XSS-safe output - the compiler sanitizes the attributes and the URLs | ✅ |
| F-28 | A dependency audit and a secret scan, in CI | ✅ |
| F-29 | The plugin permission store (deny by default, a reason, an expiry) | ✅ |
| F-30 | **EXT-01 Phase 2b** - the sandboxed plugin host: the plugin runs in a **worker**, every privileged call is checked against the approved capabilities, and a refusal is reported as `NOVA-EXT-8002` | ✅ |
| F-31 | **SEC-04 Phase B** - the preview in its own webview, with the capability token a compromised renderer cannot read | [DONE] Studio capability gating is opt-in (`devProject` enables it for `nova dev`): the server injects the token `<script>` plus a fetch wrapper into the Studio page (`renderStudioHtml` + `injectCapabilityScript`), the ten mutating endpoints (`/__nova_api/source|operation|undo|redo|theme|motion|routes|assets/import|assets/remove|fonts/add`) demand the `x-nova-capability` header (401 otherwise), tokens get a 12h sliding TTL and a denial counter rides on `/__nova_api/status`. A drive-by page from another origin cannot read the token and cannot mutate. Covered by `tests/phase7_security.test.ts`. |
| F-32 | Runtime env config - one artifact, many environments, no rebuild | ✅ |
| F-33 | A 401 handler - an expired session goes to the login and keeps the intended URL | [DONE] every page runs the `__nova_auth_runtime`: `window.__novaHandleAuth(status, url)` fires on 401/403/419, dispatches `nova:auth-expired` and, when the integrator defines `window.__NOVA_AUTH__ = { login: '/login' }`, navigates to the login with `?return=<intended URL>`; `window.novaReturnTo(fallback)` honours the return address but refuses external and protocol-relative values (no open redirect). The form submit runtime captures the response status and steps up before the generic refusal message. Covered by `tests/phase7_security.test.ts` (the runtime runs through `node:vm`). |
| F-34 | A stronger secret scanner - entropy based, with an allowlist | [DONE] `nova security` gains the high-entropy rule (`shannonEntropyBits`, NOVA-SEC-1005): a long random quoted string (≥ 18 chars, ≥ 4.25 bits/char, mixed charsets) becomes a warning finding — prose, hex ids and placeholder runs stay out. Projects accept known values in `nova.security.toml` entries by `fingerprint` (`sha256:<12 hex>` from `fingerprintOf`) or by `pattern` regex, each with a reason and an optional expiry — an expired entry stops accepting and the finding resurfaces. Loader problems (bad TOML, bad regex) are surfaced as problems, and `SecurityScanResult.allowlisted` counts the accepted values. Covered by `tests/phase7_security.test.ts`. |
| F-35 | Analytics, consent, PII redaction | [DONE] the analytics runtime (`window.novaSetAnalyticsConsent`, `window.novaTrack`) records nothing before the visitor grants consent (`localStorage nova_analytics:consent`), redacts payload strings before they leave the page, and ships them to the bounded `POST/GET /__nova_api/analytics` endpoints where every string is redacted **again** server-side (`redactPiiString`/`redactPiiDeep`). Analytics counters show up in the observability status. Covered by `tests/phase6_analytics.test.ts`. |

### 4. Styling, design systems and accessibility

| # | Feature | Status |
|---|---|---|
| F-81 | Plain CSS out of the box | ✅ |
| F-36 | Design tokens - `themeTokens` in the manifest | ✅ |
| F-37 | The ARIA model, the roles, `lang` | ✅ |
| F-38 | Theming and dark mode | ✅ |
| F-39 | **An icon set** - a small, curated SVG set, inlined into the page | ✅ |
| F-40 | **Fonts** - a self-hosted font stack in the manifest, a catalog with the **real** family names, and a download that works from the **CLI** (`nova fonts add`) **and from the Studio** | ✅ |
| F-41 | **An automated a11y audit** - `nova a11y`, over the element trees, checked in CI | ✅ |
| F-77 | **The design panel** - the fonts, the palette and the gradient, in the Studio, with a **preview** of every font and of the gradient | ✅ |
| F-78 | **Gradients** - a gradient with as many stops as the designer wants, for the page and for any section | ✅ |
| F-79 | **Animate from the right-click menu** - the text and the sections | ✅ |
| F-80 | **The dialog component** - a real modal: the backdrop, the close button, the focus, the Escape key, and the `openDialog:`/`closeDialog:` actions | ✅ |
| F-42 | Component testing (Testing Library) | [DONE] `@nova/testing`: `createComponentHarness(components).render(name, `{ props, slots }`) returns `{ html, text, count(), dump }` with deterministic rendering, prop-default interpolation, slot substitution, escaping and a depth guard. Covered by `tests/component_testing_harness.test.ts`. |

### 5. Media and assets

| # | Feature | Status |
|---|---|---|
| F-43 | Responsive images - the ladder, the retina variants, the hash-addressed storage | ✅ |
| F-44 | Placeholders - the LQIP and the dominant colour | ✅ |
| F-45 | Video - HLS/DASH, the renditions, the sprite sheets | ✅ |
| F-46 | The asset manager - the index, the usage, the duplicates | ✅ |
| F-47 | The Studio's video menu - "Extract frame as image", "Trim / Crop / Convert..." | ✅ |
| F-48 | The Studio's image menu - "Optimize image (WebP + srcset)", "Convert to AVIF" | ✅ |
| F-49 | **The image menu at video parity** - a dialog with the format, the crop, the max width and the quality, plus the image info (the dimensions, the format, the alpha channel, the file size) | ✅ |
| F-50 | Audio - a small element and the same pipeline the video uses | [DONE] `audio` renders as a real `<audio>` (the catalog entry existed; the Studio palette has `+ Audio` and the asset manager already mapped audio files). New `audio.transcode` FFmpeg job in `@nova/media` (mp3/libmp3lame, ogg/libvorbis, m4a/aac, `--bitrate`, `-vn` so a video's soundtrack can be extracted, optional `-ss`/`-t` trim, optional stream-copy) routed through the shared engine (`createMediaEngine` now routes `audio.*` to the process backend like `video.*`). `nova media audio <source> [--preset mp3|ogg|m4a] [--bitrate 128k] [--start] [--duration] [--json]` stores under `assets/audio/`; `POST /__nova_api/media/audio-convert` powers the Studio's right-click "Convert / Trim audio..." dialog (format + bitrate + trim, result inserted as an `<audio controls>` after the node). Covered by `tests/media_audio.test.ts` (11). |
| F-51 | **MED-03** - background removal (a model adapter), the original restorable | 🟡 It is a *model* job, so the model itself is project-supplied and never bundled: `BackgroundRemovalAdapter` + a registry (`registerBackgroundRemovalAdapter`/`requireBackgroundRemovalAdapter`) in `@nova/media/src/cutout.ts`, and `removeBackgroundToAsset` in the web engine stores the cutout hash-addressed under `assets/cutouts/` while the original stays untouched - the "restorable" property is a no-op by construction (both files remain). `nova media cutout <img> [--adapter id] [--json]` refuses loudly (exit 2) when no adapter is registered instead of silently degrading. Covered by `tests/models.test.ts` (3). Remaining: shipping/consuming an example adapter (an ONNX runtime or an API client) is a product decision like F-67. |

### 6. Animation and motion

| # | Feature | Status |
|---|---|---|
| F-52 | The fixed theme presets | ✅ |
| F-53 | A real motion engine - keyframes, a timeline, scroll and enter triggers | ✅ (GAP-MOT-01..04) |

### 7. 3D and WebGL

| # | Feature | Status |
|---|---|---|
| F-54 | Host 3D - an embedded custom element (`<model-viewer>`-style) or a Three.js canvas. **Do not build a WebGL engine** | 🟡 Both halves shipped. (1) `nova add <pkg> --scaffold <name>` installs any library (e.g. `nova add three`) and scaffolds a real island under `src/islands/<name>.ts` that imports it and mounts under the `widget` element (F-82 bundling); `three` gets a working WebGL starter, other packages a generic starter; the island is never overwritten and invalid names are refused. (2) The official `<model-viewer>` adapter: a `model` element (`model(src: "assets/models/scene.glb", alt: "...")` renders a `data-nova-model-src` mount with `role="img"` + `aria-label` and the children as the no-JS fallback; the build generates the shipped viewer island into `.nova/islands/nova-model-viewer.ts` (the project's own `three` resolves), bundles it to `assets/bundles/nova-model-viewer-<hash>.js` (dev: `DevServer.bundleIslandsInHtml`; export: inside the artifact) and rewrites the mount into a widget mount with `props.src`. Without `three` installed the page keeps the fallback and the export reports a warning. Runtime page URL for the model comes from the marker. **v2: viewer controls** - `model` accepts `camera: "[x, y, z]"` (initial camera position), `fov`, `controls: "true"` (drag-to-orbit + wheel zoom via OrbitControls with damping), `autorotate: "<n>"` (camera auto-rotate speed, `controls` implied) and `spin: "false"` (the model self-spin is on by default, unchanged from v1). The options compile to one `data-nova-model-opts` JSON attribute and merge into the widget props at rewrite time; `background` rides the rewriter too (fix: it was previously emitted but never reached the viewer). With controls the camera orbits; without them the model self-spins exactly as before. Covered by `tests/models.test.ts` (F-54 rows). |
| F-55 | A declarative scene graph (the R3F idea) - after the platform bets | ✅ v1+v2+v3 shipped (unblocked by F-10/F-11): `scene3d`, `camera`, `light`, `object` compile to one JSON graph mounted by a shipped Three.js viewer island (`nova-scene-viewer-<hash>.js`, same bundle pattern as the model viewer), hydrating `visible` like models. `object` accepts `model` (GLTF via GLTFLoader) or primitives (`box|sphere|knot|torus|cylinder|cone|plane`) with `pos/rot/scale/color/spin/roughness/metalness`; `camera` takes `pos/lookAt/fov`; `light` takes `ambient|directional|point|spot` + `intensity/color/pos`. An empty `scene3d` degrades to a plain div with its children. **v2: interactivity** - `object(id: "x", onclick: "<action>", hover: true, anim: "spin|bob|pulse|orbit", speed: <n>)`: hover raises a raycast emissive highlight with a pointer cursor, `anim` runs time-based looped motions (bob/pulse/orbit around the authored pose; `anim: "spin"` falls back to the `spin` attribute), and a click announces `nova:scene-click {id}` and routes the authored action through the island bridge's action dispatcher. **v3: scene timelines** - a `timeline(name: "intro", duration: "2.5", easing: "linear|easeIn|easeOut|easeInOut", loop: "restart|pingpong|none", autostart: "true")` child of the scene3d carries `track(object: "hero", channel: "pos|rot|scale", keys: "0=0,4,0; 1=0,0,0")` children (`t=x,y,z` groups, degrees for rot, a single value unfolds for scale / yaws for rot; keys sorted, unverifiable groups dropped); the graph carries `timelines`, the viewer interpolates them each frame with a per-track covered map (a playing timeline wins its channel over spin/bob/pulse/orbit that frame), `loop: none` ends with a `nova:scene-timeline-end {name}` event, `stop` restores the authored pose, and playback is started by `autostart` or the new dispatcher arms `playTimeline(/'name')` / `pauseTimeline` / `stopTimeline` (clicking a timeline target routes the action). Duration clamps to \[0.05, 3600\]s. |
| F-56 | The asset pipeline - glTF/Draco/KTX2, with the same hash-addressed storage | 🟡 Three layers shipped. (1) `glb`/`gltf`/`ktx2` are first-class asset kinds; `analyze3dFile` in `@nova/assets` validates containers by magic bytes; `nova media model <file> [--json]` stores hash-addressed under `assets/models/`; dev/preview/export serve `model/gltf-binary` / `model/gltf+json` / `image/ktx2`. (2) The transcodes stay external tooling with a planner case in `@nova/media` (`model.optimize`: argv construction + hash-addressed output storage; `toolCommand`/`toolArgs` point at the detected tool) and `nova media model-optimize <glb> [--no-draco] [--texture-compress ktx2] [--tool] [--json]` drives it - a missing tool is a config error (exit 2), like ffmpeg. **v3: real-tool verification + precise tool plumbing** - the PATH tool is probed (`--version`) before any transcode, so an unusable install (missing, or a Windows `.cmd` shim that a `shell:false` spawn cannot execute) returns an actionable config error naming `npm i -g @gltf-transform/cli` and the `--tool node --tool-arg <path-to-cli.js>` escape hatch; when found, the human report adds the detected version (verified against the real gltf-transform 4.5.1 end-to-end: real GLB in, Draco-compressed GLB stored hash-addressed; note pm installs expose `bin/cli.js`, `dist/cli.mjs` is a library). Conditional tests run the real tool when it is on PATH and skip otherwise. Covered by `tests/models.test.ts` (F-56 rows). |

### 8. Tooling, quality and operations

| # | Feature | Status |
|---|---|---|
| F-57 | The unit and integration tests | ✅ 1197 tests, 85 files |
| F-58 | The browser tests - Playwright drives the real Studio in the real Chrome | ✅ 14 tests |
| F-59 | The CI, the deploy adapters, the pnpm monorepo | ✅ |
| F-60 | The docs and the changelog | ✅ |
| F-61 | A visual-regression baseline - the Studio's look is a product surface | [DONE] `e2e/visual-baseline.spec.ts` screenshots the Studio preview against a committed baseline (`toHaveScreenshot`; update deliberately with `--update-snapshots`). |
| F-62 | Driving the visual editor in the browser - the inspector, the drag and drop, the conflict panel | [DONE] `e2e/visual-editor.spec.ts`: palette insert, inspector, source write-back; a padding style edit landing in the source file and the preview CSS; a real 409 source conflict surfacing the resolution panel with Keep Mine winning. |
| F-79 | **The component library** - the Studio's drop-in page sections | [DONE] Eight curated `.nv` sections (hero, feature grid, nav bar, pricing card, contact form, footer, CTA banner, image+text) in `STUDIO_COMPONENT_LIBRARY` (web-engine); `GET /__nova_api/snippets` lists them, `POST /__nova_api/snippet` parses one on demand through the bare auto-entry and returns a fresh tree with collision-free `lib-` ids every insert. The Studio has a toggleable, searchable Library panel inserting a snippet as one `insert_child` op. Covered by `tests/studio_library.test.ts` and `e2e/canvas-editing.spec.ts`. |
| F-80 | **Canvas text editing** - double-click to edit text in the preview | [DONE] The preview bridge turns a text-bearing element (`p`/`h1-6`/`button`/`a`/`label`/`span`/`td`) `contenteditable` on double-click; on blur/Enter the bridge posts `nova:text_change {id,key,text,original}` and the Studio commits it as a `set_attribute` op (Enter commits, Esc cancels, unchanged text is a no-op). A stale-id fallback recovers the live node by matching the original text, because repatches keep old `data-nova-id`s after a source rewrite. Covered by `e2e/canvas-editing.spec.ts`. |
| F-81 | **External library injection** - the frontend ecosystem, on Nova's terms | [DONE] New `script` element (`script(src: "https://cdn.../chart.umd.js", defer: "true")` or inline code via `script(content: "...")` - the content is emitted raw, element children are refused, `javascript:`/`vbscript:`/`file:` srcs are sanitized to `#`). Manifest `settings.scripts: [{src, placement: head\|body, async, defer, integrity (SRI), crossorigin}]` injects one `<script>` per entry into every page (head by default, before Nova's own runtime in the body), validated in `@nova/project-model` (https URLs or root-relative paths only). `settings.csp.scriptSrc` extends the preview/export CSP's `script-src` with the CDN origins, so nothing loads that the manifest did not declare. Covered by `tests/external_scripts.test.ts` (10). |
| F-83 | **Module/bundler layer** - TS/TSX island entries compiled to standard JS | [DONE] New `@nova/bundler` package: an esbuild-driven `Bundler` (`bundle({entry, params, token})` → `{bytes, hash, format, cached, files, meta}`) with a content-hash cache (`BoundedLRUCache`, same inputs = instant rebuild), a bounded concurrency queue, cancellation and absolute-path entry resolution. `DevServer.getBundler()/getBundlerStats()/bundleSource(entry, params)` bundles a TS/JS entry, tree-shakes/minifies it and stores the output in the project asset store (`assets/bundles/<name>-<hash12>.js`) via `importAsset`, so identical bundles are written once. esbuild is a real workspace dependency (v0.28). Covered by `tests/bundler.test.ts` (7). |
| F-82 | **Islands** - the `widget` element + the TS/TS entry runtime | [DONE] `widget(src: "src/islands/counter.ts", props: '{"start":7}')` in the element catalog renders a mount-point div (`data-nova-widget-src` + `data-nova-widget-props`; element children stay as the no-JS fallback). A module-level islands rewrite (`collectIslandEntries`/`resolveIslandEntry`/`rewriteIslandEntries` in web-engine) bundles each entry (guarded: project-relative TS/JS modules only - URLs, `..` and unknown extensions refused), stores the minified ESM under `assets/bundles/<name>-<hash12>.js` and rewrites the attribute. The dev preview bundles before serving (`DevServer.bundleIslandsInHtml`, repeated compiles dedupe through the bundler cache), `exportAsync` ships the bundles inside the artifact (`assets/bundles/...`) and surfaces unbundled islands as export warnings. The `__nova_islands_runtime` boots every mount's default export as `mount(api)` where `api` bridges `{root, props, getState, setState, action, onState}` onto the page's `__nova_state`/`setNovaState`/action dispatcher and the `nova:state-changed` event; bare `assets/...` specifiers are resolved against `document.baseURI` before dynamic `import()` (a bare specifier cannot execute). `.js`/`.mjs` now serve as `text/javascript` (module scripts refuse octet-stream), and the Studio bridge's capture-phase selection collector lets clicks inside a widget root pass through (island interactivity beats canvas selection). Covered by `tests/islands.test.ts` (9) and `e2e/islands.spec.ts` (2). |
| F-84 | **The CSS pipeline** - real stylesheet files compiled through the bundler | [DONE] New `stylesheet` element: `stylesheet(src: "src/styles/theme.css")` renders `<link rel="stylesheet" href=... data-nova-css-src=...>` with the raw project entry. The same bundler rewrite that handles islands now collects CSS entries (`@import`s resolved and the sheet minified by esbuild natively - `.css` entries compile without a JS format), stores the sheet as `assets/bundles/<name>-<hash12>.css` (dev: the project asset store via `importAsset`; export: inside the artifact) and rewrites both the marker and the visible `href` to the bundled path, so the page never 404s on the raw source. CSS serves as `text/css` in both dev and the static preview. `.scss`/`.less` and URL sources are refused like island entries. Covered by `tests/islands.test.ts` (4 new, 13 total incl. islands) and `tests/bundler.test.ts` (CSS entry bundling, 8 total). |
| F-63 | Preview environments - a per-branch preview | [DONE] `nova export --branch <name>` (CLI passes the export into `.nova/previews/<slug>`) or `nova preview [--branch <name>] [--port <n>] [--env <name>] [--list]: the branch is exported, tagged with `nova.preview.json` (`loadGitBranch` picks the current branch when none is given), the environment's flag variables are baked in (`applyEnvironmentConfig`), and a `StaticPreviewServer` serves the artifact statically with the same security headers as the dev preview (no watch, no compilation, traversal-proof). Covered by `tests/phase6_preview.test.ts`. |
| F-64 | Feature flags - a flag is a variable in the deploy environment | [DONE] a flag **is** a variable of the deploy environment: `nova dev --env <name>` injects the `nova.deploy.toml` variables into every served page as `window.__NOVA_ENV__` (deployed sites already get them via `applyEnvironmentConfig`, and both paths share the escaping `novaEnvScript`), and the pages run the `__nova_flags_runtime`: `window.getFlag(name, fallback)`, `window.isFlagOn(name)` (true/1/on) and `window.__novaFlags()`. Covered by `tests/phase6_flags.test.ts`. |
| F-65 | Error tracking and tracing - forward the `nova:state-changed` and `nova:form-result` events | [DONE] the runtime keeps a `window.__novaTelemetry` ring buffer (seq-tagged, 2 KB-capped payloads, `onEvent()` subscribe) over `nova:state-changed` / `nova:form-result` / `nova:runtime-error` / `nova:action` / `nova:invalidated` / `nova:stream-error`, calls `window.__novaOnError` for error events; the DevServer accepts batches via bounded `POST /__nova_api/telemetry` (allowlisted names, 413/400 rejects) and serves `GET /__nova_api/telemetry`. Covered by `tests/telemetry_client.test.ts` and `tests/observability.test.ts`. |
| F-66 | Observability - the DevServer's status endpoints only | [DONE] `DevServer.getObservabilityStats()` (uptime, requests, apiOps, sseRefreshes, errors, lastError) is in `/__nova_api/status` and a new `GET /__nova_api/metrics`. Covered by `tests/observability.test.ts`. |
| F-67 | Analytics, session replay, monetization, billing | 🟡 v1 shipped (the replay half): `settings.replay { enabled, maxEvents }` turns on a consent-gated, PII-safe recorder (`REPLAY_RUNTIME_SCRIPT`), or `nova dev --replay` instruments the preview. It records clicks (5-deep CSS path, text as mask bullets), inputs (values masked, passwords dropped), navigations, state notices and frontend errors into a session posted to `POST /__nova_api/replay` (10-event batches, allowlist `replay-*`, batch ≤50, body ≤100KiB, per-event ≤1KiB). Every string is redacted again server-side, sessions keep at most 500 events (overflow → `dropped`), and at most 20 sessions are kept. `GET /__nova_api/replay` lists summaries (`getReplayStats`), `?id=` returns the full session (`getReplaySession`). Covered by `tests/session_replay.test.ts` (8) and `e2e/session_replay.spec.ts` (2: the consent door keeps the recorder inert until granted; clicks and inputs land masked and PII-redacted server-side). The monetization and billing halves are cut for now (by choice) and stay out of scope. |

### 9. AI and the protocol layer

| # | Feature | Status |
|---|---|---|
| F-68 | **AI-01** - a provider adapter and structured ops: prompt -> validated ops -> diff -> accept/reject/rollback. The core works offline | ✂️ cut for now (by choice) - revisit later |
| F-69 | Streaming responses | ✂️ cut for now (by choice) - revisit later |
| F-70 | Tool calling and agents | ✂️ cut for now (by choice) - revisit later |
| F-71 | **The MCP server** - expose Nova's tools to an agent. Nova already has both halves: the diagnostics contract and the LSP | ✅ |
| F-72 | A copilot in the editor - diagnose, explain, fix (the ingredients exist) | ✂️ cut for now (by choice) - revisit later |
| F-73 | AI-generated UI | ✂️ cut for now (by choice) - revisit later |
| F-74 | **AI-02** - text-to-video orchestration: the jobs, the preview, the compression, the insert as an asset | ✂️ cut for now (by choice) - revisit later |

### 10. The platform (not the frontend, but it ships the frontend)

| # | Feature | Status |
|---|---|---|
| F-75 | PKG-01 Phase 1 - the Tauri shell, the sidecar, the Studio in a window | ✅ |
| F-76 | PKG-01 Phase 2 - the self-contained installer (a bundled Node), the code signing, the auto-update, the preview in its own webview | ✅ DONE - self-contained runtime, fail-closed signing pipeline, signed update channel, separate preview window (the editor's DOM bridge remains) |

---

## The remaining work, in phases

The 27 open items are grouped so each phase leaves the product usable. The
first phase is deliberately made of small, already-unblocked work.

| Phase | Goal | Items | Starts |
|---|---|---|---|
| **1** | **Finish the app surface** | ~~F-24~~ ✅ | **done** |
| 2 | Agent surface | ~~F-71~~ ✅ | **done** |
| 3 | Data depth | ~~F-19, F-21, F-22, F-25~~ ✅ | **done** |
| 4 | Performance and delivery | ~~F-07, F-08~~ ✅ | **done** |
| 5 | Quality, DX and observability | ~~F-09, F-42, F-61, F-62, F-65, F-66~~ ✅ | **done** |
| 6 | Deploy, growth and compliance | ~~F-35, F-63, F-64~~ ✅; ~~F-67 v1~~ ✅ (session replay shipped; monetization/billing cut for now) | **done** |
| 7 | Security, platform and ecosystem | ~~F-31, F-33, F-34~~ ✅; F-76 ✅ | **done** |
| 8 | Media and 3D | F-50, F-51, F-54, F-55, F-56 | after Phase 5 |
| 9 | AI | ✂️ cut for now (by choice): F-68, F-69, F-70, F-72, F-73, F-74 - only F-71 (MCP) done | cut |
| 10 | Architecture bets | F-10, F-11, F-55 v1+v2+v3 | last |

### Phase 1 - the easiest place to start

The first slice, **F-06 + F-20 + F-23**, is done. The table sorts, filters
and paginates over the rows the page already has, and it can append a
server-backed next page. **F-17 + F-18** are done too: forms validate and
writes can be optimistic with a rollback. **F-38 + F-52** finish the design
surface: a page has a light/dark/system mode and five fixed presets.
**F-24** closes the phase: a long list no longer means a long DOM.

- **F-06 is done:** the table's `sort` and `filter` are state-key driven -
  a header click toggles the direction, `aria-sort` reports it, and the
  runtime reorders or hides the rendered rows without a rebuild.
- **F-20 is done:** `table(page: "page", pageSize: "perPage")` clamps the
  page and hides the rows outside it, and
  `loadMore(rows, "/api/rows?cursor={cursor}")` fetches the next cursor
  page, appends its rows, and stores the new cursor.
- **F-23 is done:** a `for` directly inside a table compiles to a `<tbody>`
  loop and its rows stay valid HTML; filter, page controls and fetched rows
  work together.
- **F-17 is done:** `form(validate: "errors")` validates on submit and
  revalidates on input/change, blocks the action and the POST when invalid,
  focuses the first bad field, and reports through
  `aria-invalid`/`nova:form-invalid`.
- **F-18 is done:** `optimistic(key, value, "url")` (and a form's
  `optimistic` attribute) changes state first, then rolls back if the server
  refuses - `nova:optimistic-commit`/`nova:optimistic-rollback`.
- **F-38 is done:** `settings.theme` accepts `light`, `dark` and `system`;
  the compiler emits both palettes, the runtime switches the
  `data-nova-theme` attribute without a rebuild, and the choice persists in
  `localStorage`.
- **F-52 is done:** five fixed presets (Midnight, Ocean, Forest, Sunset,
  Mono) ship light and dark palettes, `settings.themePreset` selects one, and
  the Studio exposes a preset picker next to the mode buttons.
- **F-24 is done:** `for (item in items, virtual: "40", overscan: "5")` marks
  the loop as virtual. The compiler renders the first window only and the
  runtime renders the visible slice, with spacer rows/elements that keep the
  scrollbar at the full height of the list. A table loop stays a `<tbody>`,
  and a loop without a valid height stays an ordinary loop.

**Why this was the easy start:** the compiler, runtime `if`/`for`, shared
stores and fetched data all existed. The table needed no new architecture -
it is a small set of attributes, state keys and actions over the markup Nova
already emits. The work is testable in a unit test and in the browser.

**Definition of done for the first slice:** a table can sort by a column,
filter by a text query, and page through rows loaded from a data source; the
header exposes `aria-sort`, the filter has a label, and the browser test
clicks a header and filters a fetched list without a rebuild. All are
covered by `tests/table.test.ts`, `tests/app_layer.test.ts` and the browser
suite.

**Implementation order:**
1. ~~Sort and filter over an in-memory row array.~~ Done: F-06.
2. ~~Client-side page controls over the same rows.~~ Done: F-20.
3. ~~Cursor/load-more over server-backed pagination.~~ Done: F-20 + F-23.
4. ~~Form validation with inline errors.~~ Done: F-17.
5. ~~Optimistic writes with rollback.~~ Done: F-18.
6. ~~Virtualization of a long loop.~~ Done: F-24.

### Phase 2 - the agent surface

**F-71, the MCP server**, is done: `nova mcp` speaks the Model Context
Protocol on stdio, so an agent can work on a Nova project with the tools Nova
already has.

- **The server** is dependency-free (Node built-ins only, like the language
  server) and serves both protocol eras: the legacy `initialize` handshake
  (through `2025-11-25`) and the modern one, where every request carries its
  version in `_meta` and `server/discover` reports what is supported. An
  unsupported version is refused with the list of the supported ones.
- **The tools** are `nova_diagnose`, `nova_explain`, `nova_fix`,
  `nova_read_source`, `nova_search`, `nova_apply_edit` and `nova_undo` - the
  diagnostics contract and the project model, not a second protocol.
- **Safety**: every path is project-relative and confined to the project root,
  and every write goes through the transaction journal. An edit returns the
  inverse edits, so `nova_undo` restores the file byte for byte.
- Covered by `tests/mcp.test.ts` (21), including a real stdio handshake
  against the built CLI.

### Phase 3 - the data depth

**F-19, F-21, F-22 and F-25** are done: the data layer now knows what the
backend promises, keeps itself fresh, and does not lose a write when the
network is down.

- **F-25 is done - the contract.** `nova contract generate openapi.json`
  turns the backend's OpenAPI document into `nova.contract.json`: the schemas
  it declares, the endpoints it exposes and the shape each answer has. The
  manifest points at it with `"contract": "nova.contract.json"`. The contract
  is a plain JSON file, so it can also be written by hand, and
  `nova contract check` checks it.
- **F-19 is done - the answers are checked.** Every answer the runtime
  receives is checked against the contract. A mismatch is reported in the
  state (`contractViolation`), through the `nova:contract-violation` event and
  as `NOVA-RUN-6003`; a data source the contract does not cover is reported
  at build time as `NOVA-PROJ-3006`, because it is not checked at all.
- **F-21 is done - the page refreshes itself.** The manifest declares the
  real-time streams (`"realtime": { "streams": [...] }`). The runtime opens
  them with `EventSource`, and an event that names the queries it invalidates
  makes the runtime fetch them again (`nova:invalidated`).
- **F-22 is done - a write is not lost.** A write that cannot reach the
  network is queued instead of being rolled back (`nova:write-queued`,
  `NOVA-RUN-6004`), and the queue is sent when the browser is back online
  (`nova:write-replayed`).
- Covered by `tests/contract.test.ts` (21), `tests/data_depth.test.ts` (11)
  and a browser test that breaks the contract, then repairs it with an event.

### Phase 4 - performance and delivery

**F-07 and F-08** are done: the exported app ships one chunk per route and a
manifest of everything it emitted, and the deploy knows what it is uploading.

- **F-07 is done - the routes are chunks.** `nova export --split` (and
  `nova build --split`, `nova deploy --split`) writes every route's markup as
  `routes/<name>.<hash>.html`, content-hashed, and turns the inline runtime
  into one cacheable `nova.<hash>.js`. The page points at them through
  `window.__nova_routes`, and the runtime fetches a route's fragment on
  navigation (kept for the session, prefetched on hover), falls back to a
  full navigation when a fragment cannot be fetched, and seeds the route's
  own state and data sources - which also fixes client-side navigation to a
  data-driven route. The Studio's preview never splits: its templates stay
  inline for the element picker.
- **F-08 is done - the manifest and the deploy.** Every build writes
  `nova.manifest.json`: every emitted file with its SHA-256, size and kind.
  The deploy verifies that the artifact is complete before publishing
  anything, and compares it with the last release's manifest, so it reports
  exactly which chunks changed and which are unchanged (an incremental
  upload's work list). The artifact is also self-cleaning: an export prunes
  the files the previous manifest listed, that it did not emit this time, and
  that carry a generated name (an old hashed route fragment, runtime chunk or
  asset) - user files in the output directory (robots.txt, CNAME) are never
  touched, and a cache replay prunes the same way. The removal is reported as
  a build warning.
- Covered by `tests/route_chunks.test.ts` (15), `tests/build_prune.test.ts`
  (3: rebuild, sync export, replay-over-newer-build) and a browser test that
  exports a split app, navigates and checks the cache survived.

## The image menu at video parity

The image menu now has the same dialog as video: `openImageDialog(nodeId, src)`
covers output format, crop box, target widths, quality and image info, and
applies the result through the same undoable `applyOp`. What remains out of
scope for the image menu itself is replacing the source image (handled by the
assets panel) and background removal (MED-03, a product decision).

| Action | Video | Image | Status |
|---|---|---|---|
| Convert the format | ✅ | ✅ (WebP, AVIF) | done |
| Trim / duration | ✅ | n/a | - |
| **Crop** | ✅ | ✅ | done |
| **Resize / scale** | ✅ | ✅ | done |
| **The quality** | ✅ | ✅ | done |
| **The image info** (the dimensions, the file size) | ✅ | ✅ | done |
| Replace the source image | - | ✅ (assets panel) | done |
| Extract a frame | ✅ | n/a | - |
| Background removal | - | ✅ (MED-03) | product decision |

## What is in flight

- **F-06, the component kit** - done. `card`, `field`, `stat` and `badge`
  are first-class structural elements; `dialog` carries behaviour. The
  table's `sort` and `filter` are done too: `table(sort: "sort",
  order: "order", filter: "query")` names state keys, a header click toggles
  the direction, `aria-sort` reports it, and the runtime reorders or hides
  the rendered rows without a rebuild.
- **F-20/F-23, the rest of the table** - done. Page controls clamp and hide
  rows; a table `for` compiles into a `<tbody>` and stays valid HTML;
  `loadMore(rows, "/api/rows?cursor={cursor}")` appends the next cursor page.
  Covered by `tests/table.test.ts`, `tests/app_layer.test.ts` and the
  browser suite.
- **F-17/F-18, validation and optimistic writes** - done. A form with
  `validate: "errors"` blocks an invalid submit and marks the fields; an
  `optimistic(key, value, "url")` action (or a form's `optimistic` attribute)
  shows the change first and rolls it back on a refusal. Covered by
  `tests/forms_validation.test.ts` and a browser test that refuses the write
  with a 409.
- **F-38/F-52, theming and presets** - done. The page carries
  `data-nova-theme`, switches light/dark/system without a rebuild, remembers
  the choice in `localStorage`, and five fixed presets supply a light and a
  dark palette. `settings.themePreset` selects one; `themeTokens` override
  individual colours. The Studio has mode buttons and a preset picker.
  Covered by `tests/theme_presets.test.ts` and a browser test that reloads
  the page.
- **F-24, virtualization** - ✅ done. `for (item in items, virtual: "40",
  overscan: "5")` compiles to a marked loop that renders only the visible
  window; the runtime swaps the window on scroll and keeps the scroll height
  with spacers. A table loop stays a `<tbody>` and an ordinary loop is
  untouched. Covered by `tests/virtualization.test.ts` and a browser test that
  scrolls a 500-row list.
- **F-71, the MCP server** - ✅ done. `nova mcp` speaks the Model Context
  Protocol on stdio (both the legacy handshake and the modern per-request
  version) and exposes `nova_diagnose`, `nova_explain`, `nova_fix`,
  `nova_read_source`, `nova_search`, `nova_apply_edit` and `nova_undo`. The
  paths are confined to the project and the writes are journaled. Covered by
  `tests/mcp.test.ts` and a real stdio handshake against the built CLI.
- **F-19/F-21/F-22/F-25, the data depth** - ✅ done. The contract
  (`nova contract generate openapi.json`) says what each endpoint returns;
  the runtime checks every answer against it (`NOVA-RUN-6003`) and reports the
  data sources it does not cover (`NOVA-PROJ-3006`). The declared SSE streams
  invalidate the queries they name, and a write that cannot reach the network
  is queued and sent when the browser is back online (`NOVA-RUN-6004`).
  Covered by `tests/contract.test.ts`, `tests/data_depth.test.ts` and a
  browser test.
- **F-07/F-08, route chunks and the manifest** - ✅ done. `nova export
  --split` writes one file per route (`routes/<name>.<hash>.html`) and the
  inline runtime as one cacheable `nova.<hash>.js`; the runtime fetches a
  route on navigation and seeds its state and loads. Every build writes
  `nova.manifest.json` (path, SHA-256, bytes, kind) and the deploy verifies
  the artifact and reports which chunks changed since the last release.
  Covered by `tests/route_chunks.test.ts` and a split-export browser test.
- **F-49, the image menu at parity** - ✅ done.
- **F-16, the shared client-state store** - ✅ done. `stores` in the
  manifest are in scope for every component and route; a store may be a
  primitive value or a `load` source (kept as `{ loading, data, error }`),
  actions write through the same `window.__nova_state`, and a component's
  local state shadows a store of the same name. Covered by
  `tests/stores.test.ts`.
- **GAP-APP-01, the runtime parts are done** - ✅ the compiler emits both
  `if` branches and the `for` body as templates; the runtime switches the
  branch and repeats rows when state changes, including a fetched list that
  starts empty. Values are escaped and URL attributes are sanitized.
  Covered by `tests/app_runtime.test.ts` and the browser suite.
- **Phase 5 - quality, DX and observability - is done** (F-09, F-42, F-61, F-62, F-65, F-66). Phases 1 to 4 were done.
