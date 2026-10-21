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
| F-06 | **A component kit** - the components as *first-class elements*, not copy-paste snippets. **Done:** `card`, `field`, `stat`, `badge` (structural 🟢) and `dialog` (the first one with behaviour 🟢 - it opens, it closes, it takes the focus, it answers the Escape key 🟢). **Left:** the table's `sort`/`filter` | 🟢 |
| F-07 | Route-level code splitting - the compiler knows the route graph | ⬜ |
| F-08 | Chunked assets and a manifest - the deploy uploads the hashed chunks | ⬜ |
| F-09 | A linter and a formatter for `.nv` (the serializer exists) | ⬜ |
| F-10 | Server rendering / SSG / ISR - today the export is static only | ⬜ |
| F-11 | Streaming, partial hydration, islands | ⬜ |

### 2. State and data

| # | Feature | Status |
|---|---|---|
| F-12 | A server-state cache - dedup by URL, stale-while-revalidate, GC | ✅ |
| F-13 | Cancellation - an `AbortController` per request | ✅ |
| F-14 | Retry with a backoff, and a timeout (a 4xx is not retried) | ✅ |
| F-15 | An error boundary - `nova:runtime-error`, one failing widget does not take the page down | ✅ |
| F-16 | A per-component state store (today the state is per component only) | ⬜ |
| F-17 | Form state and validation (the forms POST, but nothing is validated) | ⬜ |
| F-18 | Optimistic updates - the state changes first and rolls back if the server refuses | ⬜ |
| F-19 | Response validation - the types are compile-time only, the backend can change shape | ⬜ |
| F-20 | Pagination - `load("/api/rows?cursor=…")` plus a "load more" action | ⬜ |
| F-21 | Real-time - an SSE connection whose events invalidate the affected queries | ⬜ |
| F-22 | Offline and queued writes | ⬜ |
| F-23 | Tables - sort, filter, paginate | ⬜ |
| F-24 | Virtualization - a long list without a long DOM | ⬜ |
| F-25 | A shared type contract - a generated client from the backend's OpenAPI | ⬜ |

### 3. Auth, security and privacy

| # | Feature | Status |
|---|---|---|
| F-26 | A configurable CSP, per project | ✅ |
| F-27 | XSS-safe output - the compiler sanitizes the attributes and the URLs | ✅ |
| F-28 | A dependency audit and a secret scan, in CI | ✅ |
| F-29 | The plugin permission store (deny by default, a reason, an expiry) | ✅ |
| F-30 | **EXT-01 Phase 2b** - the sandboxed plugin host: the plugin runs in a **worker**, every privileged call is checked against the approved capabilities, and a refusal is reported as `NOVA-EXT-8002` | ✅ |
| F-31 | **SEC-04 Phase B** - the preview in its own webview, with the capability token a compromised renderer cannot read | ⬜ |
| F-32 | Runtime env config - one artifact, many environments, no rebuild | ✅ |
| F-33 | A 401 handler - an expired session goes to the login and keeps the intended URL | ⬜ |
| F-34 | A stronger secret scanner - entropy based, with an allowlist | ⬜ |
| F-35 | Analytics, consent, PII redaction | ⬜ |

### 4. Styling, design systems and accessibility

| # | Feature | Status |
|---|---|---|
| F-35 | Plain CSS out of the box | ✅ |
| F-36 | Design tokens - `themeTokens` in the manifest | ✅ |
| F-37 | The ARIA model, the roles, `lang` | ✅ |
| F-38 | Theming and dark mode | ⬜ |
| F-39 | **An icon set** - a small, curated SVG set, inlined into the page | ✅ |
| F-40 | **Fonts** - a self-hosted font stack in the manifest, a catalog with the **real** family names, and a download that works from the **CLI** (`nova fonts add`) **and from the Studio** | ✅ |
| F-41 | **An automated a11y audit** - `nova a11y`, over the element trees, checked in CI | ✅ |
| F-77 | **The design panel** - the fonts, the palette and the gradient, in the Studio, with a **preview** of every font and of the gradient | ✅ |
| F-78 | **Gradients** - a gradient with as many stops as the designer wants, for the page and for any section | ✅ |
| F-79 | **Animate from the right-click menu** - the text and the sections | ✅ |
| F-80 | **The dialog component** - a real modal: the backdrop, the close button, the focus, the Escape key, and the `openDialog:`/`closeDialog:` actions | ✅ |
| F-42 | Component testing (Testing Library) | ⬜ |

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
| F-50 | Audio - a small element and the same pipeline the video uses | ⬜ |
| F-51 | **MED-03** - background removal (a model adapter), the original restorable | ⬜ |

### 6. Animation and motion

| # | Feature | Status |
|---|---|---|
| F-52 | The fixed theme presets | ⚠️ |
| F-53 | A real motion engine - keyframes, a timeline, scroll and enter triggers | ⬜ |

### 7. 3D and WebGL

| # | Feature | Status |
|---|---|---|
| F-54 | Host 3D - an embedded custom element (`<model-viewer>`-style) or a Three.js canvas. **Do not build a WebGL engine** | ⬜ |
| F-55 | A declarative scene graph (the R3F idea) - after the platform bets | ⬜ |
| F-56 | The asset pipeline - glTF/Draco/KTX2, with the same hash-addressed storage | ⬜ |

### 8. Tooling, quality and operations

| # | Feature | Status |
|---|---|---|
| F-57 | The unit and integration tests | ✅ 967 tests, 66 suites |
| F-58 | The browser tests - Playwright drives the real Studio in the real Chrome | ✅ 4 tests |
| F-59 | The CI, the deploy adapters, the pnpm monorepo | ✅ |
| F-60 | The docs and the changelog | ✅ |
| F-61 | A visual-regression baseline - the Studio's look is a product surface | ⬜ |
| F-62 | Driving the visual editor in the browser - the inspector, the drag and drop, the conflict panel | ⬜ |
| F-63 | Preview environments - a per-branch preview | ⬜ |
| F-64 | Feature flags - a flag is a variable in the deploy environment | ⬜ |
| F-65 | Error tracking and tracing - forward the `nova:state-changed` and `nova:form-result` events | ⬜ |
| F-66 | Observability - the DevServer's status endpoints only | ⚠️ |
| F-67 | Analytics, session replay, monetization, billing | ⬜ (a product decision) |

### 9. AI and the protocol layer

| # | Feature | Status |
|---|---|---|
| F-68 | **AI-01** - a provider adapter and structured ops: prompt -> validated ops -> diff -> accept/reject/rollback. The core works offline | ⬜ |
| F-69 | Streaming responses | ⬜ |
| F-70 | Tool calling and agents | ⬜ |
| F-71 | **The MCP server** - expose Nova's tools to an agent. Nova already has both halves: the diagnostics contract and the LSP | ⬜ (high leverage, do early) |
| F-72 | A copilot in the editor - diagnose, explain, fix (the ingredients exist) | ⬜ |
| F-73 | AI-generated UI | ⬜ |
| F-74 | **AI-02** - text-to-video orchestration: the jobs, the preview, the compression, the insert as an asset | ⬜ |

### 10. The platform (not the frontend, but it ships the frontend)

| # | Feature | Status |
|---|---|---|
| F-75 | PKG-01 Phase 1 - the Tauri shell, the sidecar, the Studio in a window | ✅ |
| F-76 | PKG-01 Phase 2 - the self-contained installer (a bundled Node), the code signing, the auto-update, the preview in its own webview | ⬜ |

---

## The order

| # | What | Why it is here |
|---|---|---|
| 1 | ~~Runtime env config~~ | ✅ done (F-32) |
| 2 | ~~Client-side routing, then the route prefetching~~ | ✅ done (F-02, the prefetch warms the cache on hover) |
| 3 | **A component kit + icons + fonts** | the design-system story (F-06, F-39, F-40) |
| 4 | **EXT-01 Phase 2b + SEC-04 Phase B** | the sandbox and the capability token (F-30, F-31) |
| 5 | **The MCP server** | the agent story, built on the diagnostics contract (F-71) |
| 6 | Optimistic updates, pagination, real-time, a typed client | on top of the cache (F-18, F-20, F-21, F-25) |
| 7 | 3D | host it; the declarative scene graph comes last (F-54 - F-56) |
| 8 | AI-01, then AI-02 | the provider adapter, then the orchestration (F-68, F-74) |
| 9 | MED-03, PKG-01 Phase 2 | the model adapter, the signed installer (F-51, F-76) |
| 10 | **Build the actual software** | the end goal |

## The image menu at video parity - the concrete gap

The video menu has a **dialog** behind "Trim / Crop / Convert...". The image
menu has two single-shot actions and no dialog, so it is **not at parity yet**.

| Action | Video | Image | Status |
|---|---|---|---|
| Convert the format | ✅ | ✅ (WebP, AVIF) | done |
| Trim / duration | ✅ | n/a | - |
| **Crop** | ✅ | - | ⬜ |
| **Resize / scale** | ✅ | - | ⬜ |
| **The quality** | ✅ | - | ⬜ |
| **The image info** (the dimensions, the file size) | - | - | ⬜ |
| Replace the source image | - | - | ⬜ (the assets panel does it) |
| Extract a frame | ✅ | n/a | - |
| Background removal | - | ✅ (MED-03) | ⬜ |

**The plan:** one `openImageDialog(nodeId, src)` that mirrors
`openMediaDialog` - the output format ✅, the crop box ✅, the target widths
✅, the quality ✅ - and applies the result through the same
`applyOp` ✅ so it is undoable ✅. The endpoint grows a `crop` and a
`quality` parameter ✅ and reuses the image engine ✅ (one engine, one
governor ✅).

## What is in flight

- **F-06, the component kit** - ✅ **done:** `card`, `field`, `stat` and
  `badge` are first-class elements 🟢. They are *structural* 🟢: each one
  compiles to more than one HTML node 🟢 (the card becomes a header + a
  body + a footer 🟢, the field becomes a label + a control + a help + an
  error 🟢), the author's children become the body 🟢, and the
  stylesheet ships with the page 🟢 - so a component works in the Studio
  preview and in the exported page alike 🟢, with no runtime JavaScript
  🟢. `dialog` 🟢 is the first one that carries *behaviour* 🟢: it
  opens, it closes, it takes the focus, and it answers the Escape key 🟢.
  **Left:** the table's sort and filter 🟢.
- **F-49, the image menu at parity** - ✅ done.
- **The next thing:** the table's sort and filter 🟢, then order item 4 🟢 -
  **EXT-01 Phase 2b + SEC-04 Phase B** 🟢 (the sandbox and the capability
  token 🟢), then the MCP server 🟢.
