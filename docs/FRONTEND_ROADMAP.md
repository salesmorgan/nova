# The frontend stack - what Nova still needs

**Scope:** the parts of a modern frontend stack that Nova does **not** own
yet: the rendering loop, the data layer, auth and security, the design
system, the media pipeline, motion, and 3D.

**The other half** - the tooling, the operations and the AI/MCP layer - is in
[`FRONTEND_FUTURE_UPDATES.md`](./FRONTEND_FUTURE_UPDATES.md).

**A rule that decides every item below:** *build or integrate?* Nova's
identity is deliberate - it compiles to **standard HTML/CSS/JS**, with no
lock-in, no server and no bundler. So the things that are *Nova's* (the
language, the compiler, the Studio, the motion model, the media pipeline,
the diagnostics, the deploy, the package manager) get **built**; the things
that belong to the ecosystem (the database, the ORM, the auth server, the
bundler, the 3D engine, the icon set) get **integrated**.

---

## 1. Rendering and the core loop

| What | Who does it | Nova |
|---|---|---|
| Component model and reactivity | React, Vue, Svelte, Solid | ✅ a compiled declarative language, no VDOM |
| Conditional UI and lists | React, Vue, Svelte | ✅ runtime `if`/`else` and `for` over fetched state; both branches and the loop body ship as templates |
| Router | React Router, TanStack Router, Nuxt | ✅ client-side routes, **route layouts ✅** (the manifest's `routeLayouts` ✓) |
| Server rendering / SSG / ISR | Next, Nuxt, Astro | ⚠️ static only - no SSR, no ISR |
| Streaming, partial hydration | React 19, Qwik | ❌ |
| Islands | Astro | ❌ |
| Build / bundler | Vite, esbuild, Turbopack | ✅ **done** - the compiler is the bundler: route-level chunks (`--split`) and a content-hashed build manifest |
| Dev server + HMR | Vite | ✅ SSE + keyed-morph reload |
| Type system | TypeScript | ✅ the language is typed (manifest, catalog) |
| Lint / format | ESLint, Biome, Prettier | ❌ |

**To do**
1. ~~**Layouts**~~ ✅ - the manifest's `routeLayouts` names the layout
   component of a route ✓; the route's content goes into the layout's
   default slot ✓ (a `data_nova_slot` outlet ✓), so the chrome is written
   once ✓.
2. ~~**Route-level code splitting**~~ ✅ - `nova export --split` writes one
   file per route (`routes/<name>.<hash>.html`, content-hashed) and the
   inline runtime as one cacheable `nova.<hash>.js`; the runtime fetches a
   route's fragment on navigation, prefetches it on hover, and falls back to
   a full navigation when it cannot be fetched.
3. ~~**Route prefetching**~~ ✅ - the runtime prefetches a route's data and,
   now, its fragment on hover and focus; the navigation is client side, and
   the route's state and data sources are seeded from the route table.
4. ~~**Chunked assets and a manifest**~~ ✅ - every build writes
   `nova.manifest.json` (every emitted file with its SHA-256, size and kind);
   the deploy verifies the artifact is complete and reports which chunks
   changed since the last release.
5. **Incremental / partial hydration** - later, with the performance work.

---

## 2. State and data

| What | Who does it | Nova |
|---|---|---|
| Server-state cache (dedup, SWR, GC) | TanStack Query, SWR, Apollo, urql | ✅ **done** - dedup by URL, stale-while-revalidate, retry with backoff ✓ |
| Client-state store | Redux, Zustand, Pinia, Jotai | ✅ **done** - `stores` in the manifest are shared by every component and route (primitive values or a `load` source with `{ loading, data, error }`); local component state shadows a store of the same name |
| Form state + validation | React Hook Form, Zod, Valibot | ✅ **done** - `form(validate: "errors")` validates on submit and input/change, blocks an invalid submit, marks `aria-invalid`, and reports `nova:form-invalid`/`nova:form-valid` |
| Optimistic updates | TanStack Query | ✅ **done** - `optimistic(key, value, "url")` changes state first and rolls back on a refusal; a form's `optimistic` attribute does the same |
| Request cancellation | AbortController | ✅ |
| Retry, backoff, timeout | every data layer | ✅ |
| Real-time (WS/SSE) | Socket.io, Liveblocks | ✅ **done** - an SSE stream whose events invalidate the queries they name |
| Offline / queued writes | Workbox, TanStack Persist | ✅ **done** - a write that cannot reach the network is queued and sent when the browser is back online |
| Tables (sort, filter, paginate) | TanStack Table, AG Grid | ✅ state-key driven sort/filter, page controls, cursor load-more |
| Virtualization | TanStack Virtual, react-window | ✅ `for (item in items, virtual: "40", overscan: "5")` - only the visible window is in the DOM, the scroll height is kept with spacers |
| ORM, migrations, RLS | Prisma, Drizzle | ✅ *deliberately not Nova's job* |

**To do**
1. ~~**A query cache**~~ ✅ - dedup by URL ✓, stale-while-revalidate ✓,
   retry with a backoff ✓, and a request that is replaced is cancelled ✓.
2. ~~**Cancellation**~~ ✅ - an `AbortController` per request ✓.
3. ~~**Retry and timeout**~~ ✅ - exponential backoff with jitter ✓ (a client
   error is not retried ✓).
4. ~~**An error boundary**~~ ✅ - the runtime catches its own errors ✓ and
   reports them as `nova:runtime-error` ✓; the data sources are isolated per
   state ✓, so one failing widget does not take the page down ✓.
5. ~~**Optimistic updates**~~ ✅ - the state is changed first and rolled back if the
   server refuses ✓ (`optimistic(key, value, "url")`, plus a form's
   `optimistic` attribute).
5. ~~**Response validation**~~ ✅ - the contract says what each endpoint
   returns, and the runtime checks every answer against it. A mismatch is
   reported (`NOVA-RUN-6003`), and a data source the contract does not cover
   is reported at build time (`NOVA-PROJ-3006`).
6. ~~**Pagination**~~ ✅ - `loadMore(rows, "/api/rows?cursor={cursor}")` fetches the next cursor page, appends its rows, and stores the new cursor.
7. ~~**Real-time**~~ ✅ - an SSE stream whose events invalidate the affected
   queries (`nova:invalidated`).
8. ~~**A shared type contract**~~ ✅ - `nova contract generate openapi.json`
   writes the contract of the project, so the URL and the type of an answer
   are tied together.
9. ~~**Offline / queued writes**~~ ✅ - a write that cannot reach the network
   is queued (`nova:write-queued`) and sent when the browser is back online
   (`nova:write-replayed`).

---

## 3. Auth, security and privacy

| What | Who does it | Nova |
|---|---|---|
| Cookie sessions, CSRF | Auth.js, Lucia, better-auth | ✅ the app's own code; the backend owns the session |
| Token refresh | OAuth2/OIDC libraries | ✅ app code |
| Route guards | every router | ✅ `navigate()` |
| CSP | headers, helmet | ✅ **configurable per project** |
| XSS-safe output | every framework | ✅ the compiler sanitizes attributes and URLs |
| Dependency audit | `npm audit`, osv-scanner | ✅ `nova security` + CI |
| Secret scanning | gitleaks, trufflehog | ⚠️ a pattern scanner, not gitleaks-grade |
| Plugin permissions | - | 🚧 the permission store (Phase 1 done) |
| Sandboxed third-party code | - | ❌ EXT-01 Phase 2b |
| Analytics, consent, PII redaction | PostHog, Amplitude | ❌ |

**To do**
1. ~~**EXT-01 Phase 2b**~~ ✅ - the **sandboxed plugin host** ✅. A plugin is a
   package that ships a `nova.plugin.json` ✅ (an entry, an API version and the
   capabilities it asks for ✅); its code runs in a **worker** ✅, so it never
   touches the page, the DOM or the project's files directly ✅. Everything
   privileged goes through the host ✅, and the host checks the **capability**
   for every single call ✅ - `fs:<path>` ✅ and `network:<host>` ✅,
   the same strings the permission store already uses ✅. A call that was not
   approved is refused ✅ and reported as `NOVA-EXT-8002` ✅. The read stays
   inside the project ✅ whatever the grant says ✅. `nova plugins list` ✅
   shows what each plugin declares and what the project has approved ✅.
    **Also done — the plugin's page surface:** a plugin contributes to a page in two
    ways today ✅. (1) **Declarative components** ✅ - `contributes.components` in
    `nova.plugin.json` registers `nova:sdk/<Name>` in the project graph (an
    explicitly declared `packages` entry is required — a component that lands on
    every page should be an opt-in, unlike the plugin *awareness* routes that
    auto-discover) ✅. (2) **Calls into the sandboxed worker** ✅ - the page
    declares a data source `state x = load("plugin:<pkg>.<op>")` ✅; the compile
    exempts `plugin:` sources from the API-contract check (`NOVA-PROJ-3006`) ✅
    because the sandboxed worker is their coverage ✅, and the runtime `__novaFetch`
    POSTs `/__nova_api/plugin/call` ✅ - refusals and failures resolve into the
    usual `{ loading, data, error }` state machine ✅. The bare kernel answers
    `501` for plugin calls by design (the worker runtime is TS-only) ✅.
2. **SEC-04 Phase B** - the preview in its own webview, with the capability token that a compromised renderer cannot read.
3. **Runtime env config** - the same artifact promoted from staging to production without a rebuild.
4. **A 401 handler** - a session that expires mid-session sends the user to the login and preserves the intended URL.
5. **A stronger secret scanner** - entropy-based detection and an allowlist, in the spirit of gitleaks.

---

## 4. Styling, design systems and accessibility

| What | Who does it | Nova |
|---|---|---|
| CSS / utility CSS | Tailwind, Emotion, vanilla-extract | ✅ plain CSS |
| Design tokens | Style Dictionary | ✅ `themeTokens` in the manifest |
| Theming, dark mode | every framework | ✅ light/dark/system, five fixed presets |
| Component library | Radix, shadcn, Headless UI | ⚠️ 30 built-in elements, no component kit |
| A11y (semantics, focus, ARIA) | axe, React Aria | ✅ the ARIA model, roles, `lang` |
| A11y testing | axe-core, Playwright | ⚠️ rules exist, no automated audit |
| Icon system | Lucide, Heroicons | ✅ the catalog, no icon set |
| Typography, fonts | next/font, Fontsource | ❌ |

**To do**
1. **A component kit** - the common blocks (a card, a table, a form field, a
   dialog) as first-class elements, not as copy-paste snippets. **The kit is
   done** 🟢: `card` 🟢, `field` 🟢, `stat` 🟢 and `badge` 🟢 are
   structural 🟢 - they compile to structure 🟢 (the card becomes a
   header + a body + a footer 🟢), the stylesheet ships with the page 🟢, and
   they need no runtime JavaScript 🟢. `dialog` 🟢 is the first one that
   carries behaviour 🟢: it opens, it closes, it takes the focus, and it
   answers the Escape key. **The table is done too:** `sort`/`filter` are state-key driven (header click, `aria-sort`, no rebuild), `page`/`pageSize` turn the rows into pages, a table `for` compiles into a valid `<tbody>`, and `loadMore` appends the next cursor page.
2. ~~**An icon set**~~ ✅ - 24 icons ✅, drawn on one 24x24 grid with a
   2px stroke ✅ so they read as one family ✅. `icon(name: "check")`
   inlines the SVG ✅: an icon is not a request ✅, and an icon that
   arrives before the CSS does not flicker ✅. The icon is hidden from the
   screen readers by default ✅ and announced when the author gives it a
   label ✅. An unknown name is **visible** ✅ - a dashed circle with
   the name the author wrote ✅, never a silent blank ✅.
3. **The design panel** ✅ - one panel with the **fonts** ✅, the
   **palette** ✅ and the **gradient** ✅, in **three font
   sections** ✅:
   - **Fonts** ✅ - the fonts the project has, each shown in **its own
     typeface** ✅ (the sample is rendered with a real `@font-face`      against the project's own font file ✅, so the preview is the
     truth ✅, not a name in a list ✅).
   - **Downloading** ✅ - the catalog, searchable ✅, with a
     **Download** button per family ✅. The download happens **in the
     Studio** ✅: the file is fetched and self-hosted ✅, and the
     manifest is updated ✅ - the same code the CLI uses ✅, so the
     panel and the terminal behave the same ✅.
   - **Downloads** ✅ - what the project has ✅, with the file it
     came from ✅ and the font to use for the page ✅.

   The palette edits the theme tokens ✅; the gradient editor takes **as
   many stops as you like** ✅ (a linear or a radial one ✅, with an
   angle ✅), shows a **live preview** ✅ of the gradient itself    ✅, and can put it on the page ✅ or straight onto the selected
   section ✅. The preview now receives the design tokens ✅ - it
   used to drop them ✅, so the panel changed nothing the author could
   see ✅.
4. **Gradients on the sections** ✅ - the gradient is a normal
   `background-image` style ✅, so a section, a card or any element can
   carry one ✅.
5. **Animating from the right-click menu** ✅ - "Animate the text..." and
   "Animate the section..." ✅ open the project's animations ✅ and
   put one on the element ✅. A component can be animated too ✅ -
   the component kit used to drop the animation attribute ✅.
6. ~~**Fonts**~~ ✅ - the manifest declares the fonts 🟢:
   `settings.fonts` 🟢, each with a family 🟢, a project-relative
   source 🟢, the weights 🟢, the style 🟢 and the
   `font-display` 🟢. The compiler emits an `@font-face` per file 🟢 and
   makes the first one the page's font 🟢 (`--nova-font` 🟢). The font is
   served from the project's **own** assets 🟢, never from a CDN 🟢, so
   nothing about the user leaks to a third party 🟢; a remote source is
   rejected by the manifest 🟢.
4. ~~**An automated a11y audit**~~ ✅ - `nova a11y` ✅ audits the project
   over the **element trees** ✅, so the rules are exact ✅ and no HTML parser
   is needed ✅. It catches what a compiler cannot see on its own ✅: an
   image without an alternative ✅, a heading that skips a level ✅, a
   control with no name ✅, a button or a link with no name ✅, a
   duplicate id ✅, a positive tabindex ✅, a table with no header row
   ✅, and a page with no `h1` or no `main` ✅. The CI runs it ✅.

---

## 5. Media and assets

| What | Who does it | Nova |
|---|---|---|
| Responsive images, AVIF/WebP | Next Image, sharp | ✅ the ladder, retina variants, hash-addressed |
| Placeholders (LQIP, blur-up) | Next, Chakra | ✅ LQIP + dominant colour, also in the Studio preview |
| Video (HLS/DASH) | hls.js, video.js, mux | ✅ the adaptive stream |
| Image optimization CDN | imgix, Cloudinary | ✅ (the ladder) |
| Fonts | - | ❌ |
| Audio | - | ✅ the transcode pipeline (`POST /__nova_api/media/audio-convert`, the media router's `audio.transcode` job) + the Studio dialog |
| 3D assets | glTF/GLB, Draco, KTX2 | ❌ |

**The Studio's media menu** ✅ - the right-click menu is the same for
every element ✅ (Duplicate ✅, Delete ✅, Copy ID ✅) and it has media
specific entries ✅:
- **A video** ✅: "Extract frame as image @ 12.34s" ✅ (the frame lands in
  the assets ✅) and "Trim / Crop / Convert..." ✅ (the media dialog ✅).
- **An image** ✅: "Optimize image..." ✅, "Convert to AVIF" ✅ and
  "Image info" ✅. **The image menu is at video parity** ✅: "Optimize image..."
  opens a dialog with the same shape as the video's ✅ - the output format ✅,
  the crop box ✅, the max width ✅ and the quality ✅. It calls
  `POST /__nova_api/media/image-ladder` ✅, which builds the responsive ladder ✅
  (cropping first ✅, when a box is given ✅) and answers with the variants ✅,
  the `srcset` ✅, the `<picture>` markup ✅, the LQIP ✅ and the dominant
  colour ✅. The Studio then points the element at the new variant ✅, sets the
  `srcset` and the `sizes` ✅, sets the intrinsic size ✅ (so the page does not
  jump when a cropped image arrives ✅) and uses the LQIP as the placeholder
  background ✅ - so the image becomes a blur-up, responsive image ✅ without
  leaving the Studio ✅. "Image info" calls `POST /__nova_api/media/image-info` ✅,
  which reads the metadata without re-encoding ✅ and shows the dimensions ✅,
  the format ✅, the alpha channel ✅ and the file size ✅.

**To do**
1. **Fonts** - with the metrics-based fallback (no layout shift) ✓.
2. **3D assets** - see §7 ✓.

**Audio is done** (2026-11-11): a small element and the same pipeline the
video uses — `POST /__nova_api/media/audio-convert` runs the
`audio.transcode` job through the media router's one-governor budget, and the
Studio has the dialog.

---

## 6. Animation and motion

| What | Who does it | Nova |
|---|---|---|
| CSS transitions, keyframes | every browser | ✅ |
| Timeline / keyframe model | After Effects, Motion | ✅ the motion model |
| Scroll and event triggers | GSAP ScrollTrigger, Framer Motion | ✅ |
| WAAPI | browsers | ✅ |
| Layout animation (FLIP) | Framer Motion, Auto Animate | ❌ |
| Shared-element transitions | View Transitions API | ❌ |
| Physics springs | React Spring, Popmotion | ❌ |
| SVG morphing | Flubber, GSAP MorphSVG | ❌ |
| Lottie, Rive | lottie-web, rive | ❌ |
| 3D animation | three, react-three-fiber | ❌ |
| Reduced motion | `prefers-reduced-motion` | ✅ |

**To do**
1. **Layout animation** - the compiler knows the tree, so it can animate a re-layout ✓ (FLIP-style ✓).
2. **View transitions** - between the routes ✓.
3. **A spring model** - the motion model is the right home ✓.
4. **Lottie / Rive** - a `<motion src="…">` element ✓ (integrate ✗ — don't build an animation editor ✗).

---

## 7. 3D and WebGL

| What | Who does it | Nova |
|---|---|---|
| Renderer | three, Babylon, PlayCanvas | ❌ |
| Declarative bindings | react-three-fiber, drei | 🚧 *plausible* - Nova's tree is a tree ✓ |
| Physics | Rapier, cannon-es | ❌ |
| Asset pipeline (glTF, Draco, KTX2) | gltf-transform, Blender | ❌ |
| Shaders, post-processing | three, postprocessing | ❌ |
| LOD, streaming | three | ❌ |
| WebGPU | wgpu, Babylon | ❌ |

**To do**
1. **Host 3D, do not build an engine.** A 3D object belongs in a Nova page as an
   embedded custom element (`<model-viewer>`-style ✓) or a canvas driven by
   **Three.js** ✗ - writing a WebGL engine would be the single largest piece of
   work in this document and the least Nova-shaped ✗.
2. **A declarative scene graph** (the R3F idea) - the interesting, Nova-specific
   piece ✓ - but only *after* the platform bets ✓, because it is a big surface ✓.
3. **The asset pipeline** - glTF/Draco/KTX2 with the same hash-addressed storage ✓
   the image ladder uses ✓.

---

## The remaining work, in phases

The canonical phase plan and the first slice live in `docs/FRONTEND_COMPLETE_PLAN.md`. The short version:

| Phase | Goal | Items |
|---|---|---|
| **1** | **Finish the app surface** | ~~F-24~~ ✅ |
| 2 | Agent surface | ~~F-71~~ ✅ |
| 3 | Data depth | ~~F-19, F-21, F-22, F-25~~ ✅ |
| 4 | Performance and delivery | ~~F-07, F-08~~ ✅ |
| 5 | Quality, DX and observability | ~~F-09, F-42, F-61, F-62, F-65, F-66~~ ✅ |
| 6 | Deploy, growth and compliance | ~~F-35, F-63, F-64~~ ✅; ~~F-67 v1~~ ✅ (session replay shipped; monetization/billing cut for now) |
| 7 | Security, platform and ecosystem | ~~F-31, F-33, F-34~~ ✅; F-76 is a product decision |
| 8 | Media and 3D | ~~F-50~~ done; F-54/F-56 v1+v2 shipped (`model` element + shipped Three.js viewer island via `nova add three`/scaffold; hash-addressed glTF/GLB/KTX2 store + `nova media model` + `media model-optimize` transcode plumbing); F-51 shipped as the model-adapter layer (`nova media cutout`, model project-supplied); F-55 deferred to Phase 10 by design |
| 9 | AI | cut for now (by choice) - only F-71 (MCP) done |
| 10 | Architecture bets | F-10 v1+v2 shipped (content-addressed ISR cache replay + `nova serve` prod server with stale-while-revalidate and coalesced incremental rebuilds; **v2: per-route revalidation windows** via repeatable `--revalidate '/pattern=<sec>'`, prefix or glob, longest wins); F-11 v1+v2 shipped (per-widget `hydration="idle|visible"` + model/scene default `visible`; **v2: streaming delivery** - ProdServer pipes every response off disk, first bytes first; compile-side streaming N/A for a static exporter); F-55 v1+v2 shipped (scene3d/camera/light/object → JSON graph → shipped Three.js viewer island; **v2: interactivity** - object `id/onclick/hover/anim(spin|bob|pulse|orbit)/speed`, raycast hover highlight, `nova:scene-click` + action-dispatcher routing) |

F-07, F-08, F-17, F-18, F-19, F-21, F-22, F-24, F-25, F-38, F-52 and F-71 are done, so **Phases 1 to 6 are complete**: the fmt/lint commands, the @nova/testing component harness, the committed visual baseline plus editor e2e, `window.__novaTelemetry` and the /__nova_api/metrics + /__nova_api/telemetry endpoints shipped. **Phase 6 shipped too:** `nova lint --fix`, the drag and drop e2e, and the deploy/growth/compliance phase: analytics consent with double-sided PII redaction (`/__nova_api/analytics`), per-branch previews (`nova preview`, `nova export --branch`, `nova preview --list`) and feature flags (`getFlag()` reading the deploy environment's variables, `nova dev --env <name>`). F-67 (session replay/monetization) stays open as a product decision. **Phase 7 shipped too:** Studio capability gating for `nova dev` (the ten mutating `/__nova_api` endpoints demand the `x-nova-capability` token the server injects into the Studio page), the auth runtime (`nova:auth-expired` on 401/403/419 with a guarded `?return=` login redirect) and the entropy-based secret scanner with the `nova.security.toml` allowlist. F-76 (installer/code-signing/auto-update) stays open as a product decision. Also in place: the data layer, runtime `if`/`for`, shared stores, the table, form validation, optimistic writes, theming, the fixed presets, virtualization, the MCP server, the API contract and the route chunks.
