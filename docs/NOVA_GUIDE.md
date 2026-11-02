# Nova — The Complete Guide

> Everything about the Nova platform: what it is, how the repository is organised, what
> every package does, the whole `.nv` language, every CLI command, and worked code
> examples. Canonical, deep detail lives in `docs/NOVA_SYNTAX_SPEC.md`,
> `docs/PERFORMANCE_BUDGET.md` and the crate README
> (`packages/language-kernel-rs/README.md`); this guide is the map.

## Table of contents

| Part | Sections | Contents |
| --- | --- | --- |
| **I** | 1–10 | Overview, repo structure, the language tour, examples, manifest, command summary, kernel, engine boundary, testing, edges |
| **II** | 11–20 | The feature map deep dive: feature tree, compiler/runtime internals, media, DX layer, security, diagnostics catalogue, perf budgets, glossary |
| **III** | 21–24 | The complete CLI reference: every command and option, data model, end-to-end runs |
| **IV** | 25–28 | In-depth breakdowns: animations/motion, image features, video features, drag-and-drop |
| **V** | 29–35 | Where you edit the code: studio editor, canvas, VS Code, CLI, MCP, bootstraps, hot reload |
| **VI** | 36–37 | Project anatomy on disk; working on the repo itself |
| **VII** | 38–42 | How Nova was built: the stack, dependency ledger, per-feature techniques, CI pipeline, design rationale |

Read front-to-back for the tour; use Parts III–IV as reference; Part VII is the
architecture chapter.

---

# PART I — OVERVIEW, LANGUAGE AND SHIPPING


---

## 1. What Nova is

Nova is an end-to-end application platform for building fast, accessible websites and
apps from a small declarative language:

- **One language, `.nv`.** Each file defines one component (layout, state, reactivity)
  in a tiny, deliberately safe grammar — no inline JavaScript, no build-time code
  execution from packages.
- **Compile to static output.** Components compile to sanitised HTML/CSS plus a small
  inline runtime that owns state binding, forms, tables, loops (including virtualised
  ones), data loads, optimistic writes and theming.
- **Ship anywhere.** `nova build` / `nova export` produce static markup (optionally
  split per route); `nova deploy` publishes to six targets with atomic releases,
  rollback and a signed manifest.
- **Own toolchain.** Formatter, linter, LSP, MCP server (for AI agents), asset/media
  pipelines, security scanning, update channels — all first-party, noplugins that can
  execute code at install time.
- **Sovereign runtime.** The desktop app ships its own vendored engine binary,
  verified against the app by SHA-256 and version — it never trusts the host's
  `node`.
- **A Rust kernel for the language engine** (opt-in, parity-proven) that can lex every
  `.nv` file in-process via a NAPI addon; the TypeScript engine remains the default
  until a buffer-consuming parser justifies flipping it.

Version: **v0.1.0** (single-crate spec stage). Node floor: **20+** (enforced).
License/upgrade paths are handled by the signed update manifest (`nova update`).

---

## 2. Repository structure

```
├─ packages/                 first-party library code (pnpm workspace)
│  ├─ language/              lexer, parser, serializer, catalog, LSP-facing types
│  ├─ language-kernel-rs/    Rust tokenizer/parser + NAPI addon + CLI fallback
│  ├─ core/                  compile-to-HTML/CSS engine, runtime emission
│  ├─ bundler/               asset hashing, minify, route chunks, manifest
│  ├─ web-engine/            browser runtime (state, events, loads, theme…)
│  ├─ project-model/         nova.project.json (+ nova.toml) schema & loading
│  ├─ diagnostics/           codes lived in one place (LANG/PROJ/DEP/RUN…)
│  ├─ media/                 image ladder, HLS/DASH, sprites, audio, cutouts
│  ├─ motion/                animation document consumed by `animation:`
│  ├─ testing/               test helpers used across the workspace
│  └─ cli/                   the `nova` command (bin.js → dist)
├─ apps/
│  └─ desktop/               Electron shell + Rust main + sidecar-core.mjs
├─ editors/                  editor integrations
├─ e2e/                      Playwright end-to-end suites
├─ tests/                    unit/integration suites (vitest), parity corpora
├─ bench/ & benchmarks/      perf budgets (language, sidecar, compile…)
├─ docs/                     NOVA_SYNTAX_SPEC.md, PERFORMANCE_BUDGET.md, plans
└─ phase1-assets-*/          experiment scratch (gitignored; never name files tmp-*)
```

Key package responsibilities:

| Package | What it owns |
| --- | --- |
| `@nova/language` | `Tokenizer`, `Parser`, serializer (canonical form), element catalog, ARIA validation, accessibility diagnostics, writable/async parser entry points, kernel flag |
| `@nova/language-kernel-rs` | `lib.rs` tokenizer/parser (byte-parity with TS), `load_node.rs` JSON + zero-copy wire, `index.js` loader (addon → `nova.node`, fallback CLI), Cargo `addon` feature, staging script |
| `@nova/core` | component → HTML/CSS compilation, reactive attribute encoding (`data-nova-bind`, tmpl, model…), server-side rendering, route templates |
| `@nova/web-engine` | the runtime: state diffing, safe actions, form validation, contract checks, realtime, offline writes, route navigation |
| `@nova/bundler` | hashing/minify, `nova.manifest.json` (every emitted file + SHA-256), incremental export |
| `@nova/project-model` | manifest parsing/validation (contract, realtime, theme, permissions, suppressions) |
| `@nova/diagnostics` | canonical codes + explain text (feeds `nova diagnose`, SARIF, `fix`) |
| `@nova/media` | all media generation — see §7 |
| `@nova/cli` | every `nova <command>` (§6) |

Conventions everybody must keep:

- Windows here; line endings CRLF in the worktree, LF in repo — commits use
  `git -c core.safecrlf=false add -A`.
- Parity fixtures walk `tests/`, `phase1-fixcap-*` and `tmp-*` dirs — never leave
  `tmp-*` files at the repo root.
- Parser constructor gotcha: `new Parser(new Tokenizer(src).tokenize() as never)` —
  pass the `.tokenize()` result, not the Tokenizer.

---

## 3. The `.nv` language (complete tour)

Every `.nv` file is one declarative component:

```nova
// Comments start with //
component <Name>(<prop1>: <default>, ...) {
  state <varName> = <initialVal>

  render {
    <ElementTree>
  }
}
```

### 3.1 Sugar

```nova
// page shorthand — identical AST to component Page { render { ... } }
page {
  view {
    text "Hello"
  }
}
```

- Positional content: `text "Hi"` ≡ `text(content: "Hi")`; `button "Save"` maps to
  `label`. Accepted only on `text`, `heading`, `label`, `option`, `item`, `cell`,
  `link`, `button`. A positional value duplicating an existing attribute is rejected.
- The serializer always emits canonical form, so `page` round-trips to
  `component Page { render { ... } }`.

### 3.2 State, props, reactivity

```nova
component Counter(label: "Count", step: 2) {
  state count = 0
  state isOnline = true

  render {
    view(class: "counter") {
      text(content: "Count: {count}")
      button(label: label, onClick: "count += step")
      button(label: "Reset", onClick: "count = 0")
    }
  }
}
```

- `state name = <number | boolean | quoted string>` before `render`.
- Props live in the parentheses: defaults used when a parent doesn't pass one.
- `{varName}` interpolation in attributes and text → encoded as
  `data-nova-bind` / `data-nova-tmpl` and diffed live in the browser.
- Actions are declarative only: `onClick: "count += 1"`, boolean flips, assignment,
  `setTheme('light'|'dark'|'system')`, `toggleTheme()`, `loadMore(state, "url?cursor={cursor}")`.
  No inline JavaScript is ever executed.

### 3.3 Elements (built-ins)

| Element | HTML | Notes |
| --- | --- | --- |
| `view` `container` `card` `grid` `section` `nav` `header` `footer` `main` `aside` `article` | div/section/nav/… | layout + children |
| `text` (p) · `heading` (h2) · `link` (a) · `label` | leaves | `content`, link adds `href` |
| `button` | button | `label`, `onClick` |
| `input` · `textarea` · `select`/`option` | forms | `model:` two-way binding, native validation attrs |
| `form` | form | `onSubmit`, `validate`, `optimistic`, `action`, `result` |
| `list`/`item` | ul/li | |
| `image` · `video` · `audio` | media | `image` needs `alt` (a11y) |
| `svg` | svg | `viewBox`, children |
| `table`/`row`/`cell` | table/tr/td | table-controller state keys: `sort`, `order`, `filter`, `page`, `pageSize`; a table `for` compiles to `<tbody>` |

The authoritative catalog is `NOVA_ELEMENT_CATALOG` in `@nova/language`; unknown tags
never reach the output (rejected at parse time), and arbitrary HTML attributes that
pass the attribute grammar (minus inline `on*`) are sanitised and preserved.

### 3.4 ARIA & accessibility

```nova
button(label: "Close", aria_label: "Close dialog", role: "button")
image(src: "assets/banner.avif", alt: "Team photo")
image(src: "assets/spacer.png", alt: "")   // decorative — must be explicit
```

- Underscore → hyphen: `aria_label` → `aria-label`, `aria_hidden` → `aria-hidden`,
  `data_user_id` → `data-user-id` (full WAI-ARIA 1.2 set validated; `role` checked).
- `nova check` / `nova a11y` warn: `NOVA-LANG-2005` invalid ARIA attr/role;
  `NOVA-LANG-2006` missing accessible name (or missing `image` alt). Warnings are
  non-blocking, parse stays clean of them.

### 3.5 Forms: validation, submission, optimistic writes

```nova
component Signup {
  state email = ""
  state errors = {}
  state submitted = false
  state messages = []      // the optimistic list

  render {
    form(
      onSubmit: "submitted = true",
      validate: "errors",          // state key receiving { field: message }
      optimistic: "messages"       // append the payload to this state
    ) {
      input(type: "email", model: "email", required: true, pattern: "[^@]+@[^@]+")
      button(label: "Join")
      text(content: "Hi {email}")
    }
  }
}
```

- `model: "stateName"` (alias `bind`) two-way binds; numbers and booleans bind typed.
- `form` compiles `novalidate`; Nova owns submit, validates native constraints
  (`required`, `type`, `min/max`, `minlength/maxlength`, `pattern`), revalidates on
  input, focuses the first invalid control, and dispatches
  `nova:form-invalid` / `nova:form-valid`.
- `optimistic(key, value, "url")` inside `onClick`/`onSubmit` applies the change
  immediately, POSTs JSON, and rolls back on refusal (`nova:optimistic-rollback`),
  committing on success (`nova:optimistic-commit`). A failed *network* write is
  queued rather than rolled back (`nova:write-queued`, replayed when back online).

### 3.6 Loops, tables, virtualisation

```nova
component Orders {
  state orders = load("/api/orders")

  render {
    // table loop → <tbody>
    table(sort: "sortKey", order: "sortDir", filter: "filterText",
          page: "page", pageSize: "pageSize") {
      for (o in orders) {
        row(class: "order") {
          cell(content: "{o.id}")
          cell(content: "{o.total}")
        }
      }
    }

    // virtual list: fixed 40px rows, 5-row overdraw
    for (msg in feed, virtual: "40", overscan: "5") {
      text(content: "{msg.text}")
    }
  }
}
```

- A top-level comma in the loop head starts an option; a comma inside a nested call
  (`for (x in fn(1, 2))`) stays part of the expression.
- Missing/invalid virtual height silently renders an ordinary loop.

### 3.7 Data: loads, contracts, realtime

```nova
component Feed {
  state orders = load("/api/orders")        // declared data source
  state detail = load("/api/orders/{id}")   // parameterised contract path

  render { ... }
}
```

- `nova contract generate openapi.json` writes `nova.contract.json` from the
  backend's OpenAPI; the manifest points at it with `"contract"` (§5).
- Every runtime answer is checked against the contract; mismatches surface as
  `contractViolation`, the `nova:contract-violation` event and `NOVA-RUN-6003`.
  An uncovered source fails at build time (`NOVA-PROJ-3006`).
- Realtime invalidation via `"realtime"` streams (`EventSource`) — an event naming
  `invalidate: ["/api/orders"]` refetches and dispatches `nova:invalidated`.

### 3.8 Theming, motion, assets

```nova
  render {
    view(class: "hero", animation: "fadeIn") {
      image(src: "assets/images/hero.hash.avif", alt: "Hero")
      button(label: "Night mode", onClick: "toggleTheme()")
    }
  }
```

- `settings.theme = "light" | "dark" | "system"` compiles both palettes + `data-nova-theme`;
  boot restores `localStorage["nova:theme"]`.
- `settings.themePreset`: `midnight` `ocean` `forest` `sunset` `mono`;
  `settings.themeTokens` overrides individual colours. `setTheme`/`toggleTheme` are
  valid actions; the page dispatches `nova:theme-changed`.
- `animation: "fadeIn"` → `data-nv-anim` referencing the project motion document
  (`@nova/motion`).

### 3.9 Diagnostics (the codes that matter)

*(Quick tour — the annotated catalogue with every code, trigger and fix is §18.)*

| Code | Meaning |
| --- | --- |
| `NOVA-LANG-1001` | unexpected token / illegal character |
| `NOVA-LANG-1002` | missing delimiter |
| `NOVA-LANG-1003` | unterminated string |
| `NOVA-LANG-1004` | malformed block |
| `NOVA-LANG-2002` / `2003` | element nesting/structure |
| `NOVA-LANG-2005` / `2006` | invalid ARIA, missing accessible name |
| `NOVA-PROJ-3006` | data source not covered by the contract |
| `NOVA-RUN-6003` / `6004` | contract violation / offline write queued |
| `NOVA-DEP-1002` | dependency policy finding (suppressible in nova.toml) |

`nova diagnose --format=sarif`, `nova explain <code> --list` and `nova fix`
(`--apply`, `--include-review`, per-code) close the loop.

---

## 4. End-to-end code examples

**Counter card (the hello-world):**

```nova
component Counter(label: "Count", step: 2) {
  state count = 0

  render {
    card(class: "card") {
      heading(content: "Counter")
      text(content: "{label}: {count}")
      button(label: "+{step}", onClick: "count += step")
      button(label: "Reset", onClick: "count = 0")
    }
  }
}
```

**Astral identifiers are fine** (the TS and Rust engines agree to the unit):

```nova
component WeatherCheck {
  state 𝓐x = true                 // astral letter: 2 UTF-16 units
  state city = "São Paulo"        // astral chars inside strings round-trip

  render {
    text(content: "Sunny in {city}? {𝓐x}")
  }
}
```

**Searchable, paginated table over a contracted endpoint:**

```nova
component Team {
  state people = load("/api/people")
  state filterText = ""
  state sortKey = "name"
  state sortDir = "asc"
  state page = 1
  state pageSize = 25

  render {
    input(type: "search", model: "filterText",
          aria_label: "Filter people")
    table(sort: "sortKey", order: "sortDir", filter: "filterText",
          page: "page", pageSize: "pageSize") {
      for (p in people) {
        row {
          cell(content: "{p.name}")
          cell(content: "{p.role}")
          cell {
            link(href: "/team/{p.id}", content: "Open")
          }
        }
      }
    }
  }
}
```

**Offline-tolerant optimistic form:**

```nova
component Guestbook {
  state draft = ""
  state entries = []
  state errors = {}

  render {
    form(onSubmit: "draft = ''", validate: "errors", optimistic: "entries") {
      textarea(model: "draft", rows: 3, required: true, maxlength: 280)
      input(type: "text", model: "name", required: true,
            aria_label: "Your name")
      button(label: "Post")
    }
  }
}
```

*(A refusal rolls the entry back and `nova:optimistic-rollback` fires; losing the
network queues it with `nova:write-queued` instead.)*

**Themed landing page with motion:**

```nova
component Hero {
  state cta = "Start"

  render {
    section(class: "hero", animation: "fadeIn") {
      heading(content: "Ship fast, sleep well")
      image(src: "assets/images/hero.avif", alt: "Product screenshot")
      link(href: "/start", content: "{cta}")
      nav {
        button(label: "Dark", onClick: "setTheme('dark')",
               aria_label: "Switch to dark mode")
      }
    }
  }
}
```

`nova fmt` normalises any of these to canonical form; `nova lint` gates them.

---

## 5. The project manifest (`nova.project.json`)

```json
{
  "name": "talon-site",
  "theme": "dark",
  "settings": {
    "theme": "system",
    "themePreset": "ocean",
    "themeTokens": { "accent": "#0ea5e9" }
  },
  "contract": "nova.contract.json",
  "realtime": {
    "streams": [
      { "url": "/api/events", "invalidates": ["/api/orders"] }
    ]
  }
}
```

Environments for deploy live in `nova.deploy.toml`:

```toml
[environments.production.vars]
API_URL = "https://api.example.com"
```

Accepted policy findings are suppressed in `nova.toml` with a mandatory reason and
expiry:

```toml
[[suppressions]]
code = "NOVA-DEP-1002"
reason = "sharp needs its install script to fetch the prebuilt binaries"
expires = "2026-12-31"
```

---

## 6. Every `nova` command

*(Summary view for the tour — the complete reference with every flag, the exit-code
contract, the in/out data model and full run examples is Part III, §21–24.)*

Big surface — grouped:

- **Project lifecycle:** `init <name>` (`--template classic|blank|landing|blog`),
  `check` (`--watch`, `--strict/--ci`, `--max-warnings`, `--quiet`),
  `doctor [--json]`, `diagnose` (`--format=text|json|sarif`, `--out`),
  `explain <code>`, `fix` (`--apply`, `--include-review`, `--code`, `--max-fixes`).
- **Code quality:** `lint`, `fmt` (`--check`), `a11y` (`--json`, `--strict`).
- **Codegen/scaffolding:** `add <package>` (`--dev`, `--scaffold [name]` — installs
  into the project, **never runs install scripts**), `packages`
  (`list|remove|permissions`), `fonts` (`list|add <family> [--weight]`).
- **API contract:** `contract generate <openapi.json>`, `contract check`.
- **Assets/media:** `assets` (`list/--unused/--duplicates/--json`, `import`, `remove`),
  `media ladder <image>` (responsive `<picture>` under `assets/`),
  `media hls|dash <video>` (adaptive streaming), `media sprite <video>` (hover
  previews), `media audio` (mp3/ogg/m4a + trim), `media model`/`model-optimize`
  (3D store; external tool for Draco/KTX), `media cutout <image>` (background
  removal: `--adapter builtin-chroma` no-install, or `--adapter rembg`).
- **Build/serve:** `build` (`--minify`, `--optimize-assets`, `--split`),
  `export` (production single-page, `--split`, `--incremental`, ISR v2/F-10-ISR,
  `--branch <name>` for per-branch export F-63), `serve [port]` (static export,
  `--outdir`, revalidate patterns, Isle-view SSR patterns, `--split`,
  `--optimize-assets`, `--incremental`), `preview` (`--branch`, `--port`,
  `--list`, `--keep`).
- **Deploy:** `deploy --target <vercel|netlify|cloudflare|github|s3|rsync>`
  (`--env`, `--prod`, plus build flags), `deploy list`, `deploy rollback <id>`.
  Every release is recorded; the emitted `nova.manifest.json` verifies before publish.
- **Security:** `security secrets|deps|all` (`--audit` optional network audit,
  `--require-audit`, `--strict`, `--max-warnings`, `--json`).
- **Agents/tooling servers:** `lsp` (JSON-RPC on stdio), `mcp` (MCP tools for
  AI agents on stdio, `--project <dir>`).
- **Self-update:** `update` (`--manifest`, `--public-key`, `--current-version`,
  `--platform <os-arch>`, `--apply`, `--allow-unsigned`) against the signed
  update manifest (F-76).
- **`dev`:** lightweight preview server (`--env <name>`), `--replay` records
  consent-gated session replays visible on `/__nova_api/replay`.

Exit codes: `0` success, `1` policy violation, `2` invocation/config error, `3`
internal failure.

---

## 7. The Rust kernel (language-kernel-rs)

The break-away story, as shipped:

- `packages/language-kernel-rs/src/lib.rs` — fully byte-parity TS tokenizer/parser in
  Rust: UTF-16 offsets, astral-handled identifiers/emoji, keyword table, error kinds
  (`UNTERMINATED_STRING`, `UNEXPECTED_TOKEN`), diagnostics writer.
- `src/load_node.rs` — the NAPI addon surface: `tokenizeJson`, `parseJson`, zero-copy
  `tokenizeBuf` (flat `Int32Array`s + one values-arena string + per-value offsets),
  `tokenTypeTable`, `tokenErrorTable`, plus hand-rolled JSON writer.
- `index.js` — loader: registers `nova.node` when staged; otherwise falls back to the
  compiled CLI binary (`NOVA_KERNEL_BIN` pin or `target/{release,debug}`); `debugInfo`
  reports the mode and binary used.
- `NOVA_LANGUAGE_KERNEL=1` in `@nova/language` routes lexing through the kernel via
  the zero-copy wire (validated against the shared type table), silently falling back
  to the TS path otherwise — flag off, addon missing, cancellation token present, any
  runtime error.
- **The measured verdict:** the kernel lexes slightly slower at editor sizes than the
  TS path (default TS, flag opt-in); the ~2.5x wire win is real but the only route to
  parity at all is a future buffer-consuming TS parser. Decision recorded in
  `docs/PERFORMANCE_BUDGET.md` — the kernel stays sovereign and green, benchmarks
  guard every future attempt.
- Parity harness: every fixture under `tests/*.nv` (plus `phase1-fixcap-*` and a
  curated corpus in `tests/parity.test.ts`) must produce identical tokens and flat
  diagnostics (deduped, first wins) between engines.

Build the addon on Windows:

```
rustup run stable-x86_64-pc-windows-msvc cargo build --release --features addon
node scripts/stage-addon.cjs     # target/release/nova_language_kernel.dll → nova.node
```

---

## 8. Runtime boundary (the desktop "engine jar")

*(Quick contract — the full boot/verification walkthrough with the sidecar, Rust
shell and packaging script is §17.)*

The desktop app (Electron) never executes the host's `node`:

- a vendored Node binary + the sidecar bundle live inside the app (`runtime/`);
- `apps/desktop/sidecar/sidecar-core.mjs` strips `NODE_OPTIONS`/`NODE_PATH`, boots,
  and **fails closed** (installer-error) unless the vendored engine matches the
  SHA-256 + version recorded in `runtime.json` — the ready payload's `engine` field
  is that verified identity;
- `package-runtime.mjs` enforces `NOVA_NODE_MIN_MAJOR` (default 20), spawning the
  updater-stamped engine;
- `apps/desktop/src/main.rs` (Tauri) drives install/update/upgrade/reinstall paths
  the same way.

Rule the engine tests lock in: same byte layout, same lock behaviour, same
`nova.project.json` contract as the CLI.

---

## 9. Testing & guardrails

*(Snapshot — how the gates run, and the repo commands that trigger them, is §37;
the budgets they enforce are §19; the CI pipeline is §41.)*

- **Unit/integration:** `npx vitest run` — ~1526 tests across 118 files (state,
  kernel flag, assets, fonts, deploy, security, runtime…).
- **End-to-end:** `npx playwright test` (e2e/) — 28+ scenarios.
- **Kernel:** `cargo test` (21) + clippy clean + 59 kernel suites, incl. the 33-case
  parity corpus.
- **Type gates:** `npx tsc --noEmit` across packages; builds via `pnpm -r build`.
- **Perf budgets:** `bench/perf-budget.mjs` — compile, runtime boot, language slice,
  sidecar, with hard limits in `docs/PERFORMANCE_BUDGET.md` (RAM budget heading with
  ~66/100 MB core headroom at the measurements).

---

## 10. Where the edges are (honest state)

- Code signing + the repository secrets are still external blockers (unsigned installers).
- The kernel default stays TS until buffer-flatten is built (deliberate, measured).
- Media coverage is broad but deliberately selective (no exotic formats); `media cutout`
  quality depends on the chosen adapter, and the 3D optimize pass shells out to an
  external tool that is never bundled.
- `docs/FEATURE_PLAN.md` / `FRONTEND_*` roadmaps track the future (motion presets,
  editor integrations, 3D islands, plugin sandboxing).



---

# PART II — THE FULL FEATURE MAP AND DEEP DIVES

Everything below documents **how each feature actually works** — inputs, outputs,
internal mechanics, guarantees, failure modes, and examples. It ends with a complete
feature tree (§14), the diagnostics catalogue (§18), the performance-budget ledger
(§19) and a glossary (§20).

---

## 11. The feature tree at a glance

*(Diagram index — the same 56 features as a per-row matrix with triggers and
mechanisms is §14.)*

The whole platform in one diagram. Every leaf has a section of this guide.

```
NOVA PLATFORM
├── 1 · Language (`.nv`)                      §11
│   ├── Lexing & parsing (TS engine — default)
│   │   ├── Tokenizer (Unicode parity, astral-safe)
│   │   ├── Parser (error-recovering, diagnostics)
│   │   ├── Serializer (canonical round-trip)
│   │   └── Element catalog (NOVA_ELEMENT_CATALOG)
│   ├── Rust kernel (opt-in)
│   │   ├── lib.rs       — byte-parity lexer/parser
│   │   ├── load_node.rs — NAPI wire (JSON + zero-copy)
│   │   ├── index.js     — loader (addon → nova.node / CLI fallback)
│   │   └── NOVA_LANGUAGE_KERNEL=1 flag (validated, silent fallback)
│   ├── Sugar (page block, positional args)
│   ├── Micro-reactivity (state, props, {binds})
│   ├── Declarative actions (onClick/onSubmit grammar)
│   ├── Forms (model, validate, optimistic, offline queue)
│   ├── Table controller (sort / order / filter / page / pageSize)
│   ├── Virtual loops (virtual / overscan)
│   ├── Data (load URLs, contract gate, realtime invalidation)
│   ├── Theming (light/dark/system · presets · tokens)
│   └── Motion (animation: → data-nv-anim → motion doc)
├── 2 · Compiler & output (`@nova/core` + `@nova/bundler`)     §12
│   ├── HTML/CSS compile (sanitised, catalog-mapped tags)
│   ├── Runtime encoding (data-nova-* / nova.boot)
│   ├── SSR streaming / Isle-view SSR / ISR revalidate
│   ├── Route split (--split → routes/<name>.<hash>.html)
│   ├── Minify / asset optimisation / incremental export
│   ├── nova.manifest.json (SHA-256 ledger) & diffing
│   └── Per-branch exports & previews
├── 3 · Media (`@nova/media`, `nova … media`)                  §13
│   ├── Images — ladder (AVIF/WebP/JPEG/PNG, retina)
│   ├── Video — HLS / MPEG-DASH, sprite sheets
│   ├── Audio — mp3/ogg/m4a, trim, bitrate
│   ├── 3D — hash-addressed model store (+ external optimize)
│   └── Cutouts — built-in chroma / rembg adapter
├── 4 · Developer experience
│   ├── CLI (nova <command>)                  §6
│   ├── LSP server (JSON-RPC stdio)           §15
│   ├── MCP server (AI agents, stdio)         §16
│   ├── dev server (--env, consent replay)    §17
│   ├── Formatter / linter / quick fixes      §12.6
│   ├── Fonts (catalog + self-host)           §12.7
│   └── Packages & permissions                §16.3
├── 5 · Delivery (`nova deploy`)                              §12.5
│   ├── Six targets (vercel/netlify/cloudflare/github/s3/rsync)
│   ├── Environments (nova.deploy.toml vars)
│   ├── Signed release manifest + rollback
│   └── Update channel (signed, per-platform installers)
├── 6 · Safety & trust                                        §16
│   ├── Dependency-aware secret scanner
│   ├── Dependency policy + audit (suppressions in nova.toml)
│   ├── No install-script execution (nova add)
│   ├── Sanitised output (no on*, unknown tags rejected)
│   ├── Parser rejects arbitrary JS everywhere
│   └── Server invocation checks + diagnostics
├── 7 · Desktop engine                                        §8
│   ├── Vendored engine binary + bundle
│   ├── SHA-256 verified boot → ready payload `engine`
│   └── Fail-closed reinstall path (Tauri/Rust main)
└── 8 · Guardrails
    ├── Vitest suites (~1526 check-level)     §9
    ├── Playwright e2e (28+ scenarios)
    ├── Rust cargo tests + clippy (21, 0 warns)
    ├── Parity corpus (TS ↔ Rust, 33 case file + fixtures)
    └── Perf budgets (language / sidecar / compile)  §19
```

---

## 12. How every core feature works

### 12.1 The compiler pipeline (`@nova/core`)

**Input:** one `.nv` source file, plus the project manifest and contract.
**Output:** sanitised HTML, CSS, and the runtime script fragment.

1. **Lex** — `Tokenizer.tokenize()` scans UTF-16 code units. Token types
   (KEYWORD → EOF, indexes 0–14) and error kinds (`UNTERMINATED_STRING` (-1/0/1
   table indexes) are shared with the Rust kernel through the type tables so both
   engines carry the same contract. `quote` is carried on every STRING token with
   `start` at the opening quote, so the serializer can round-trip unmodified.
2. **Parse** — `Parser` builds the component tree. It is *error-recovering*:
   a mistake produces a diagnostic and the parse continues (§12.6 diagnostics
   model). Nesting violations turn into `NOVA-LANG-2003`, unterminated strings
   into `NOVA-LANG-1003`, illegal characters into `NOVA-LANG-1001`.
3. **Catalog map** — every child tag must exist in `NOVA_ELEMENT_CATALOG`
   (e.g. `view → <div>`, `cell → <td>`). Unknown tags never reach HTML; they are
   rejected at parse time, which is what makes sanitisation structural rather
   than a filter.
4. **Attribute encode** — attributes pass the HTML attribute grammar (inline
   `on*` handlers are refused); underscore attributes become their hyphen form
   (`aria_label → aria-label`, `data_user_id → data-user-id`). Reactive values
   encode as `data-nova-bind`, `data-nova-tmpl`, `data-nova-model`,
   `data-nova-submit`, `data-nova-anim`, and the table-controller keys.
5. **State/fronting** — `load()` state declarations collect into the route's
   `loads` (state key → URL); the initial state JSON is embedded so the page
   paints before network.
6. **Runtime emission** — `@nova/web-engine`’s boot script is emitted inline
   (or as one cacheable `nova.<hash>.js` with `--split`), owning diffs, forms,
   loads, theme and routes at run time.
7. **CSS** — styles compile from the component; class attributes pass through.
8. **Manifest** — the bundler writes one entry per emitted file:
   SHA-256, size, kind → `nova.manifest.json`, the release ledger (§12.4).

**Guarantees:** output markup contains no uncontrolled attribute value, no
unknown tag, no inline script authored by the user. That is enforced by the
tokenizer/serializer, not by string filtering — so the fuzz suites cannot escape
it.

### 12.2 Micro-reactivity at run time (`@nova/web-engine`)

- **Boot:** the inline runtime snapshots `window.__nova_state` (initial state),
  hydrates `data-nova-tmpl` text nodes (`Count: {count}` templates), binds
  `data-nova-bind` attributes.
- **Diff:** every action first mutates the state object *safely* by the action
  grammar, then runs a template pass: each `data-nova-tmpl` is evaluated again
  against the new state; attribute form texts update without touching the DOM
  node identities.
- **Typed model writes:** `input(type: "number"|"range")` binds as a number,
  checkboxes/radios as booleans, everything else as a string. `change` events
  for checkbox/radio/select; `input` for text/number/range.
- **Tables:** `sort/order/filter/page/pageSize` name *state keys*, not values.
  The runtime guards them (order stays in `{ "asc", "desc" }`) and the table loop
  pre-resolves inside the compiled `<tbody>`; when no `page` key exists the loop
  is a plain loop.
- **Virtual loops:** the fixed window is rendered by the server; at run time a
  scroll listener re-renders only the visible slice, keeping the scroll height
  via spacer rows (table) or spacer elements (list). Error-free degradation:
  invalid `virtual` height → ordinary loop.

**Events you can listen for:** `nova:form-valid`, `nova:form-invalid`,
`nova:optimistic-commit`, `nova:optimistic-rollback`, `nova:write-queued`,
`nova:write-replayed`, `nova:contract-violation`, `nova:invalidated`,
`nova:navigated`, `nova:theme-changed`.

### 12.3 Data and contracts

- `state orders = load("/api/orders")` becomes a **declared query**. The URL may
  contain a `{cursor}` parameter for `loadMore`; the query cache keys by URL.
- The manifest’s contract (`nova.contract.json`, generated from OpenAPI) names
  every endpoint the runtime is allowed to consume, with path parameters matched
  against the request path (relative and absolute URLs are the same endpoint).
- **Checked answers:** every response is validated against the contract. Failure
  is threefold: `contractViolation` in state, `nova:contract-violation`, and
  diagnostic `NOVA-RUN-6003`. An uncovered query is a build-time failure
  (`NOVA-PROJ-3006`).
- **Realtime:** `realtime.streams` opens `EventSource` per stream URL. An SSE
  event may name invalidations (`{"invalidate":[…]}`), re-fires queries and
  dispatches `nova:invalidated`. Server-sent *data* is only used for cache
  invalidation — no untrusted data lands in state.
- **Optimistic writes:** `optimistic(key, value, "url")` applies the value,
  POSTs JSON `{ [key]: value }`; refusal (`!response.ok` or `{ok:false}`) rolls
  the state back, success commits. Optional `optimistic: "form-list"` appends
  the submitted payload to a list when that state is an array, otherwise it
  replaces it.

### 12.4 Routing, split builds, SSR and ISR

- **`nova build --split`** (also on `export` and `deploy`): every route’s markup
  is written as `routes/<name>.<hash>.html`; the runtime is one cacheable
  `nova.<hash>.js`. `window.__nova_routes` carries per route its `loads`,
  initial `state`, and the fragment `src`.
- **Client navigation:** a `link(href: "/team/4")` fetches the route fragment
  (session-cached, prefetched on hover/focus), seeds the route’s state keys,
  starts its loads through the query cache, applies the route runtime parts and
  dispatches `nova:navigated`. A failed fragment fetch falls back to full
  navigation — behaviour is never broken by the optimisation.
- **ISR (server preview):** `nova serve --outdir dist --revalidate 60` or
  `--revalidate '/posts/*=30'` gives ISR patterns; a route revalidates every N
  seconds, leaving other routes static.
- **Server-side dynamic routes:** `nova serve --ssr '/posts/*'` computes those
  routes per request instead of serving static HTML.
- **Per-branch exports:** `nova export --branch feature-x` writes a branch-scoped
  export; `nova preview --branch feature-x [--keep] [--list]` serves it. Every
  branch export is recorded for review before it lands in production.

### 12.5 Deployment mechanics

- **Targets:** `vercel`, `netlify`, `cloudflare`, `github` (Pages/actions),
  `s3` (bucket + optional CDN), `rsync` (a target host over SSH).
- **Atomicity:** the emitted `nova.manifest.json` is verified on the target
  before the release is switched (per-target strategy); the release record lists
  every file. `nova deploy rollback <id>` re-publishes a previous release.
- **Environments:** keys in `nova.deploy.toml`
  (`[environments.<env>.vars]`) resolve into the export (`API_URL` style), so
  the same build hits staging then production safely.
- **Flags:** `--minify`, `--optimize-assets` (generate the image variants),
  `--split`, `--prod`, `--json`.
- **Rollback safety:** because manifests carry hashes, rollback reuses the
  previous files when identical (content-addressed), otherwise re-uploads.

### 12.6 Diagnostics and the fix pipeline

The diagnostics model is *three audiences out of one source of truth*:

1. **Human** — `nova diagnostics` prints text (`--format=text`).
2. **Machine** — `--format=json` (structured, includes related locations) or
   `--format=sarif` (GitHub code-scanning style).
3. **Editor / agent** — the LSP surfaces them live; the MCP tools return them as
   tool results.

Codes are declared once (`@nova/diagnostics`), each with severity, category,
message and (when available) docs. `nova explain <code>` prints the
documentation; `nova explain --list` prints everything.

**Quick fixes:** `nova fix` lists fixes per code with risk classes (safe fixes
are mechanically correct; review-risk ones require preview). `--apply` writes
safe ones; `--include-review` writes both (with preview). `--code` narrows to a
diagnostic; `--max-fixes` caps the write count (default 100).

### 12.7 Fonts, assets and packages

- **Fonts:** `nova fonts list` prints the catalog; `nova fonts add Inter
  --weight 400` self-hosts the family into the project (CSS + files), so nothing
  is fetched at run time from third-party CDNs.
- **Assets:** imported files get hash-addressed storage under `assets/` with an
  index that tracks every reference. `nova assets list` exposes unused and
  duplicate detection (`--unused`, `--duplicates`); `remove` refuses while the
  asset is referenced unless `--force`.
- **Packages:** `nova add three` installs into the project **without executor
  privileges** — no install scripts run (the policy decision that makes the
  supply chain boring). `nova packages list`, `remove`, and `permissions`
  inspect the project’s declared package set; `nova add three --scaffold
  model-viewer` additionally writes `src/islands/model-viewer.ts` importing the
  package.

### 12.8 Formatting and linting details

- `nova fmt` normalises the whole grammar to canonical form: `page { }` sugar
  becomes `component Page { render { … } }`, positional args become named
  attributes, quotes are normalised, nested attribute lists get consistent
  spacing. `--check` is a dry run (exit 1 when something would change).
- `nova lint` layers three rule families: parse diagnostics, structural rules
  (nesting, unknown tags, widget shape) and a11y 2005/2006 rules. `--strict`
  fails on warnings, which is what CI uses.

---

## 13. How the media pipelines work

*(Mechanics overview — the exhaustive per-flag reference for images/video/audio is
§26–27; the CLI flag tables are §22.7.)*

Each subcommand is a *pure conversion*: input file in, hashed outputs under
`assets/…`, an index entry, and (usually) ready-to-paste markup — with no
external service dependency for the core paths.

### 13.1 `media ladder <image>` — responsive images

- Generates multiple width variants (`--widths 320,640,1200`), formats
  (`--formats avif,webp,jpeg,png`), quality (`--quality 70`), retina (`--retina`
  adds 2× variants), stored hash-addressed under `assets/images/` (`--subdir`
  to nest).
- Prints `<picture>` markup with `<source>` per format and width, `sizes`
  guidance from the requested widths. The browser only downloads the variant it
  needs; the ladder never re-encodes at run time.

### 13.2 `media hls|dash <video>` — adaptive streaming

- Generates renditions (`--widths 640,1280`), segments
  (`--segment-seconds 6` default) and one manifest (`.m3u8` HLS, `.mpd` DASH)
  under `assets/video/`.
- Reference from `video` elements (`video(src: "assets/video/name/master.m3u8")`),
  letting native `<video>` adapt to bandwidth; no player library is required.

### 13.3 `media sprite <video>` — hover previews

- Samples frames (`--fps 1`, default 1 fps) into a grid sprite
  (`--frame-width 160 --frame-height 90 --columns 6 --rows 5`), stored under
  `assets/video/`. Run-time hover-preview islands scrub the sprite rather than
  starting video playback. This is the cheapest good-looking "hover to preview"
  interaction on a page with N clip rows.

### 13.4 `media audio` — audio conversions

- Converts to `mp3` (default), `ogg`, or `m4a` (`--preset`), setting `--bitrate`
  (default 128k, up to 320k) and trims with `--start <s>` / `--duration <s>`.
- Suitable for podcast pages; the output is stored under `assets/audio/`.

### 13.5 `media model` / `model-optimize` — 3D islands

- `media model <glb|gltf|ktx2>` stores the file in a hash-addressed
  `assets/models` store — the basis for `three.js` islands
  (`nova add three --scaffold model-viewer`).
- `model-optimize <glb>` runs **gltf-transform** externally (never bundled):
  Draco geometry compression (`--no-draco` to skip), optional texture transcode
  (--texture-compress ktx2|webp), arbitrary pass-through via `--tool` and
  `--tool-arg` (repeatable). Nova never *requires* the tool: a model can ship
  unoptimised, just heavier.
- **Why hashed storage:** the same bytes produce the same path, so deploys
  reuse already-uploaded assets and cache invalidation is exact.

### 13.6 `media cutout <image>` — background removal

- `--adapter builtin-chroma` is **built in, no network**: it fills the
  background when it is an even/flat-ish colour (the honest scope — a studio
  green screen or a plain product table), producing a cutout under
  `assets/cutouts`. The original is kept, so the operation is restorable.
- `--adapter rembg` shells out to a pip-installed segmentation runtime
  (`--model`, `--tool`, `--tool-arg` pass through) for harder backgrounds, at
  the cost of an external dependency the user owns.

---

## 14. Feature tree (detailed) — every capability and its trigger

| # | Feature | Trigger / syntax | Under the hood | Where it lands |
| --- | --- | --- | --- | --- |
| 1 | Component | `component Name(props) { … }` | Parser → HTML/CSS | `.nv` file |
| 2 | Page shorthand | `page { … }` | same AST as Page component | serializer normalises |
| 3 | Positional args | `text "Hi"` / `button "Save"` | maps to `content`/`label` | canonical form |
| 4 | State | `state n = 1` | `__nova_state` + diffs | runtime |
| 5 | Props with defaults | `component Card(title: "…")` | parent passes or default | parse → runtime |
| 6 | Template interpolation | `"Count: {n}"` | `data-nova-tmpl` reevaluated | runtime DOM text |
| 7 | Two-way binding | `input(type:"email", model:"email")` (alias `bind`) | `data-nova-model` writes to state | forms |
| 8 | Typed model writes | number/checkbox types | number/bool conversion on write | forms |
| 9 | Safe actions | `onClick: "count += 1"` | action grammar only, no JS | runtime |
| 10 | Themes | `setTheme('dark')` / `toggleTheme()` | data-nova-theme + `localStorage["nova:theme"]` | whole page |
| 11 | Theme presets/tokens | manifest `themePreset`/`themeTokens` | both palettes emitted, class swap | CSS |
| 12 | Motion | `animation: "fadeIn"` | `data-nv-anim` + motion doc | CSS |
| 13 | Forms | `form(onSubmit: …, validate: "errors")` | novalidate; Nova validates | forms |
| 14 | Native validation | `required min max minlength maxlength pattern` | aria-invalid + focus on fail | forms |
| 15 | Optimistic writes | `optimistic(k, v, "url")` or `optimistic: "stateKey"` | apply → POST → commit/rollback | queries |
| 16 | Offline queue | network failure on write | `nova:write-queued` → replay | queries |
| 17 | Data loads | `state l = load("/api/orders")` | query cache, route `loads` | runtime |
| 18 | Contract gate | manifest `contract` file | OpenAPI-backed checks (path params) | build + run |
| 19 | Realtime | manifest `realtime.streams` | EventSource → invalidate → refetch | queries |
| 20 | Table controller | `table(sort: …, order: …, filter: …, page: …, pageSize: …)` | guarded state keys, tbody compile | tables |
| 21 | Virtual loops | `for (x in xs, virtual: "40", overscan: "5")` | spacer rows/elements, slice render | lists/tables |
| 22 | ARIA | `aria_label`, `role`, `data_*` | underscore→hyphen + WAI-ARIA 1.2 validate | output |
| 23 | A11y audit | `nova a11y` / `nova check` | 2005/2006 warnings | diagnostics |
| 24 | Split routes | `build/export/deploy --split` | `routes/<name>.<hash>.html`, `nova.<hash>.js` | delivery |
| 25 | Client navigation | `link(href: …)` | fragment fetch, prefetch, fallback | runtime |
| 26 | ISR | `nova serve --revalidate 60` (route patterns) | stale-while-revalidate | server |
| 27 | SSR single route | `nova serve --ssr '/posts/*'` | per-request compute | server |
| 28 | Branch preview | `export --branch` + `preview --branch` | branch-scoped export dir | delivery |
| 29 | Release ledger | `nova.manifest.json` | SHA-256 per file, deployed diff | delivery |
| 30 | Rollback | `nova deploy rollback <id>` | republish, reuse hashed files | delivery |
| 31 | Image ladder | `nova media ladder` | multi-width/format `<picture>` | assets/images |
| 32 | Adaptive video | `nova media hls|dash` | renditions + segments + manifest | assets/video |
| 33 | Sprite preview | `nova media sprite` | grid frames for hover-scrub | assets/video |
| 34 | Audio convert | `nova media audio` | mp3/ogg/m4a, trim, bitrate | assets/audio |
| 35 | 3D store | `nova media model` | hash-addressed glb/gltf/ktx2 | assets/models |
| 36 | 3D optimize | `nova media model-optimize` | external gltf-transform (Draco/KTX) | assets/models |
| 37 | Cutouts | `nova media cutout` | builtin-chroma or rembg adapter | assets/cutouts |
| 38 | Font self-host | `nova fonts add <family> --weight` | catalog + project files | assets/fonts |
| 39 | Package add | `nova add <pkg> [--scaffold]` | no install-script execution | project |
| 40 | Permissions | `nova packages permissions` | declared capability list | project |
| 41 | Secret scan | `nova security secrets` | working tree patterns | security |
| 42 | Dependency risk | `nova security deps [--audit]` | lockfile + advisory feedback | security |
| 43 | Suppressions | nova.toml `[[suppressions]]` | code + reason + expiry | security |
| 44 | Diagnostics out | `nova diagnostics --format=sarif` | structured CI output | diagnostics |
| 45 | Quick fixes | `nova fix --apply --include-review` | risk classes, per-code, capped | sources |
| 46 | Formatter | `nova fmt [--check]` | canonical serializer | sources |
| 47 | LSP | `nova lsp` | JSON-RPC stdio server | editors |
| 48 | MCP | `nova mcp --project <dir>` | agent tools over MCP | AI agents |
| 49 | Dev preview | `nova dev [--env]` | lightweight server | local |
| 50 | Consent replay | `nova dev --replay` | session replay recording into `/__nova_api/replay` | dev |
| 51 | Doctor | `nova doctor [--json]` | env, manifest, permissions, cache, diagnostics | ops |
| 52 | Update channel | `nova update --manifest --public-key … [--apply]` | signed manifest per platform | desktop |
| 53 | Self-serve engine | vendored binary verification | SHA-256 boot gate | desktop |
| 54 | Rust kernel (opt-in) | `NOVA_LANGUAGE_KERNEL=1` | NAPI addon, zero-copy tokenize | language |
| 55 | Parity corpus | tests/parity + fixtures | identical tokens/diagnostics TS↔Rust | language |
| 56 | Perf budgets | bench/perf-budget.mjs | hard limits per slice | repo |

---

## 15. The developer experience layer in detail

*(Servers and dev flow — every authoring surface that edits source, and where,
is Part V, §29–35.)*

### 15.1 LSP integration

The same `@nova/language` engine powers the language server (`nova lsp`, JSON-RPC
stdio) so that **what the compiler accepts is what IntelliSense offers** — there
is no separate "language model" to drift. Editor features: diagnostics (aligned
with `nova check`), formatting via the canonical serializer, token ranges and
AST-backed hover/completions for the built-in element/attribute surface, and
quick fixes wired to the same fix pipeline.

### 15.2 MCP tools for AI agents

`nova mcp` exposes the toolchain to agents (Cursor, Claude, any MCP client):
check/format/init-style scaffolding, explain, security scan, heuristics for
deployments. The server runs over stdio on the project directory
(`--project <dir>`). Because it calls the *same* commands, agents can never
exercise a code path the CLI doesn't have — which keeps the trust model honest.

### 15.3 Dev server and consent-gated replay

`nova dev` is a lightweight preview server (`--env <name>` selects the
environment for variable resolution). `--replay` adds a recording layer: with
the user's consent, interactions are recorded into the preview's observability
API (`GET /__nova_api/replay`) so a failure can be replayed deterministically —
consent is part of the API, not a silent switch.

### 15.4 Doctor

`nova doctor [--json]` is the *one-shot environment check* — it inspects
toolchain stages (Node floor, package versions), manifest validity, project
permissions, cache state and diagnostics sanity, and is the command the desktop
app uses internally after upgrade/reinstall.

---

## 16. Security and trust, mechanically

1. **Supply chain:** `nova add` installs packages **without running any install
   script**, ever. The CLI then inspects capability/file footprints in
   `packages permissions`. Auditable suppressions require a documented reason
   and an expiry (`expires`) — and expire.
2. **Secrets scanning:** patterns over the working tree (`nova security
   secrets`), designed for pre-`deploy` runs and CI (`--strict`).
3. **Dependency risk:** lockfile analysis plus `--audit` (the package manager's
   advisory feedback); `--require-audit` makes CI fail if the audit could not
   run (a network outage is not an approval).
4. **Output sanitisation (structural):** unknown tags never compile, inline
   `on*` is rejected at parse, HTML attribute grammar enforced — the fuzz suites
   that run against the parser cannot produce an escape hatch.
5. **Untrusted runtime data:** server-sent realtime events only *name*
   invalidations; contract checks guard every read response; actions cannot
   execute JavaScript by design (declarative grammar only).
6. **Engine jar:** the desktop runtime ships a vendored engine verified by
   SHA-256 + version; host `NODE_OPTIONS`/`NODE_PATH` are stripped; on mismatch
   it **fails closed** to a "reinstall Nova" error rather than running unverified
   code.
7. **Installer/update trust:** updates come from a signed manifest (per-platform
   installer resolution) with `--allow-unsigned` as the explicit escape hatch.

---

## 17. The desktop app and the engine jar (how the boundary works)

- **Boot:** the Electron shell starts `sidecar-core.mjs` in an isolated child
  process, which strips all host redirection (`NODE_OPTIONS`, `NODE_PATH`),
  reads `runtime.json` (sha256 + version of the engine binary and the
  sidecar bundle) and **verifies** them before starting the CLI layer.
- **Ready payload:** once verified, the sidecar reports its identity — the
  same payload includes `mode` (bin/addon), the diagnostics count and the
  language/tool versions the UI consumes.
- **Fail-closed:** any mismatch (tampered cache, wrong version, missing files)
  is a hard error that surfaces as "reinstall Nova" — the app never picks a
  system fallback, never runs unverified code, and the smoke tests assert this
  behaviour on all failure paths.
- **Rust side:** `apps/desktop/src/main.rs` (Tauri) handles the installer
  lifecycle (install/update/upgrade/reinstall) and shells into the same
  verified engine jar; no code path bypasses the SHA-256 gate.

---

## 18. Full diagnostics catalogue (what each code means and when you'll see it)

Language (prefixed `NOVA-LANG-…`):

| Code | Meaning | Typical trigger | Typical fix |
| --- | --- | --- | --- |
| 1001 | Unexpected token | stray `)` `}` `,` | remove the token; `nova fix` safe |
| 1002 | Missing delimiter | unbalanced quotes/braces | close the pair |
| 1003 | Unterminated string | a `"` opened without a close | complete the literal |
| 1004 | Malformed block | `render {` without a body | give the block content |
| 2001 | Top-level out of order | statements after `render` | move state up |
| 2002 | Block nesting | block inside a leaf | use the right parent |
| 2003 | Element nesting | e.g. children under `text` | wrap in `view` |
| 2005 | Invalid ARIA | unknown attr/role value | use the validated names |
| 2006 | Missing accessible name | `button`/`link`/`image` without one | add label/alt |

Project/runtime (prefixed `NOVA-PROJ-…` / `NOVA-RUN-…`):

| Code | Meaning | When it fires |
| --- | --- | --- |
| PROJ-3001..3007 | manifest/model issues (unparsed/uncoverable query) 3006 = query not covered by the contract | `nova check`/build |
| RUN-6003 | contract violation (answer shape mismatch) | runtime read |
| RUN-6004 | offline write queued (no rollback) | runtime write |

Security/dependency (prefixed `NOVA-DEP-…` / `NOVA-SEC-…`):

- Dependency findings (policy rules; suppressible in `nova.toml` with reason +
  expiry), secrets findings (working-tree patterns), dependency-audit failures
  (`--require-audit`).

The catalogue itself lives in `@nova/diagnostics`; severity, categories, docs
and quick-fix bindings live next to every code — which is exactly what the LSP
and the MCP tools read from.

---

## 19. Performance budgets (the honest ledger)

Recorded in `docs/PERFORMANCE_BUDGET.md` from `bench/perf-budget.mjs`; the numbers
here are the current recorded snapshots, not aspirations.

- **Language slice, editor sizes (2.5 KB .nv):** TS engine ≈ **0.016 ms**,
  Rust kernel JSON-wire ≈ 0.201 ms, Rust zero-copy ≈ **0.082 ms**. The TS path
  still wins at editor scale.
- **Large file (40 KB):** TS ≈ **0.324 ms**, Rust JSON ≈ 3.56 ms, Rust zero-copy
  ≈ **1.476 ms**; with only the addon *call* isolated (no JS decode work), the
  lex itself is ≈ **0.41 ms** (~1.6× TS). Remaining gap = ~70 ns/token JS-side
  token decoding, only removable by a buffer-consuming TS parser (on hold by
  decision).
- **Core RAM:** the Windows 10× snapshot run leaves ~**66 MB headroom inside a
  100 MB core budget** in the recorded measurement.
- **Semantics of the flag:** `NOVA_LANGUAGE_KERNEL=1` — the language path
  validates the kernel's token type/error tables at runtime; any mismatch or
  failure silently reverts to TS. Default remains TS until the buffer parser
  lands and the ledger says the flip is a net win.

**Why the budgets exist:** they make performance a *testable property* — the
benchmarks fail CI when a regression makes the platform slower than the
published floor (compile, boot, sidecar, language, each with its fixed limits).

---

## 20. Glossary

| Term | Meaning |
| --- | --- |
| `.nv` | Nova component language file |
| Component | one way to declare one tree of views/state per file |
| Kernel | the Rust implementations of the language-side algorithms |
| Zero-copy wire | flat index buffers instead of JSON between addon and JS |
| Manifest | `nova.project.json` — project settings, contract, realtime, theme, permissions |
| DAO | declarative action (`onClick`/`onSubmit`) — Nova's safe-action grammar |
| Contract | `nova.contract.json` (OpenAPI-generated) checked against runtime reads |
| Offline queue | writes that fire `nova:write-queued` and replay when back online |
| Virtual loop | `for` with `virtual` height → run-time slice rendering with spacers |
| Branch preview | per-branch export dir served by ` nova preview` |
| Release ledger | `nova.manifest.json`, hash+size+kind per emitted file |
| Suppression | accepted security finding with documented reason and expiry |
| Replay | consent-gated session recording in the dev server |
| Engine jar | vendored, SHA-256-verified Node runtime inside the desktop app |
| Budget | recorded hard performance/write limits enforced by benchmarks |


---

# PART III — THE COMPLETE CLI REFERENCE

Everything the `nova` binary knows, command by command: syntax, every option,
what each command emits, exit codes, and the data files the CLI reads and
writes. (Source of truth: `nova --help` / `nova <command> --help`, v0.1.0.)

---

## 21. CLI basics

- **Binary:** `@nova/cli`, exposed as `nova` (`packages/cli/dist/bin.js` →
  `index.js`). Invoke as `nova <command> [arguments]`, or locally with
  `node packages/cli/dist/bin.js --help`.
- **Command style:** space-separated subcommands with long-option flags
  (`--flag <value>`), no short flags except `--watch (-w)` and `--quiet (-q)`.
- **Exit codes (global contract):**

| Code | Meaning |
| --- | --- |
| `0` | success |
| `1` | policy violation (diagnostics/security/lint thresholds failed) |
| `2` | invocation or configuration error (bad flag, bad path) |
| `3` | internal failure (crashed tool, missing runtime piece) |

- **Global data files the CLI owns:**
  - `nova.project.json` — the project manifest (theme/contract/realtime/settings).
  - `nova.toml` — policy & suppressions (`[[suppressions]]`, reason + expiry).
  - `nova.deploy.toml` — environments + vars per deploy environment.
  - `nova.manifest.json` — *emitted build ledger* (every file + SHA-256 + size + kind).
  - `nova.contract.json` — the API contract generated from OpenAPI.
  - `dist/` (default export/output dir), `assets/` (media store, hash-addressed).

---

## 22. Command reference

### 22.1 Project lifecycle

**`nova init <name>`** *(alias: `nova new`)*

- Scaffolds a new project directory: manifest, sources, indexes telemetry off by
  default, writes lockfile.
- `--template classic|blank|landing|blog` — starter `.nv` + assets per template;
  `blank` is the minimal empty component, `landing`/`blog` add sections, fonts
  and prebuilt routes typical of that shape.

**`nova check`** — parse current-directory project, run diagnostics + a11y style.

| Option | Effect |
| --- | --- |
| `--watch, -w` | re-check on file changes until Ctrl+C |
| `--strict, --ci` | exit 1 if any warning present |
| `--max-warnings <n>` | exit 1 when warnings exceed n |
| `--quiet, -q` | print only errors |

Emit: diagnostics list (text) with codes, line/col, fixes where offered.

**`nova doctor [--json]`** — environment check: Node version + toolchain stages,
manifest validity, project permissions, cache state, diagnostics count, engine
identity. The desktop app shells into this after upgrade/reinstall.

**`nova diagnostics`** — print diagnostics.

| Option | Effect |
| --- | --- |
| `--format=<text|json|sarif>` | text default; json totals/people; sarif for scanners |
| `--out <file>` | write the report to a file instead of stdout |
| `--quiet, -q` | only errors in text |
| `--verbose` | include messages, related locations, fixes |
| `--strict, --ci` / `--max-warnings <n>` | policy gating like `check` |

**`nova explain <code>`** — docs for one diagnostic code; `nova explain --list`
prints the whole catalogue with severities and categories.

### 22.2 Contract, packages, fonts



**`nova contract generate <openapi.json>`** — read the backend's OpenAPI document
and write `nova.contract.json` into the project (path parameters, routes
allowed, response shapes Nova checks at run time).

**`nova contract check`** — validate the manifest's declared contract; flag
loaded-at-build `load()` or `contractViolation` mismatches from the current
sources/manifest.

**`nova add <package>`**

| Option | Effect |
| --- | --- |
| `--dev` | add as a development dependency |
| `--scaffold [name]` | also write `src/islands/<name>.ts` importing the package |

*Never runs the package's install scripts.* If a package needs a script (a
native binary build like `sharp`), it won't run through Nova — the user either
accepts and installs it by hand, or suppresses the finding with a documented
reason + expiry.

**`nova packages`** — `list` (default), `remove <pkg>`, `permissions` (what the
installed set is allowed to touch).

**`nova fonts list | add <family> [--weight 400]`** — self-host font families:
### 22.3 Code quality

**`nova lint`** — layered rules: parse diagnostics, structural rules (nesting violations, leaf content) and a11y warnings (2005/2006), surfaced at editor and CI level.
**`nova fmt [--check]`** — canonicalises grammar: `page { }` sugar →
`component Page { render }`, positional args → named attributes, quote
normalisation, spacing of attribute lists, indent width. `--check` exits 1 when
a change would be needed without writing.

**`nova fix`**

| Option | Effect |
| --- | --- |
| `--apply` | apply all safe quick fixes (default is a dry-run listing) |
| `--include-review` | also apply review-risk fixes (preview required by default) |
| `--code <CODE>` | restrict to one diagnostic's fixes |
| `--json` | emit the fix plan/result as JSON |
| `--max-fixes <n>` | cap applied writes (default 100) |

**`nova a11y [--json] [--strict]`** — accessibility audit (ARIA validation,
missing accessible names, image alt checks); `--strict` fails on problems.

### 22.4 Build, export, serve, preview

**`nova build`** — compile current components to HTML/CSS + inline runtime.

| Option | Effect |
| --- | --- |
| `--minify` | minify emitted HTML/CSS/JS |
| `--optimize-assets` | generate responsive variants per `media ladder` rules |
| `--split` | emit `routes/<name>.<hash>.html` + cacheable `nova.<hash>.js` |

**`nova export`** — production single-page build (same build options) plus:

| Option | Effect |
| --- | --- |
| `--incremental` | reuse unchanged hashed assets from the previous export |
| `--branch <name>` | write a per-branch export instead (F-63 preview targets) |

**`nova serve [port]`** — serve a finished static export.

| Option | Effect |
| --- | --- |
| `--outdir dist` | which export to serve |
| `--revalidate <sec>` or `/pattern=<sec>` | ISR staleness patterns (F-10 v2) |
| `--ssr '/pattern'` | compute listed routes per request, not statically (F-11 v3) |
| `--split`, `--minify`, `--optimize-assets`, `--incremental` | build options passthrough |

**`nova preview`**

| Option | Effect |
| --- | --- |
| `--branch <name>` | the branch export to serve (default: current git branch) |
| `--list` | print the recorded branch previews as JSON |
| `--port <n>` | static preview port (default auto-assign) |
| `--keep` | skip re-export when the branch already has a preview |

**`nova dev [--env <name>] [--replay]`** — lightweight local preview server.
`--env` selects the environment for variable resolution; `--replay` records
consent-gated session replays surfaced at `GET /__nova_api/replay`.

### 22.5 Deploy

**`nova deploy`** — publish the project.

| Option | Effect |
| --- | --- |
| `--target <id>` | one of `vercel`, `netlify`, `cloudflare`, `github`, `s3`, `rsync` |
| `--env <name>` | environment (default `production`) |
| `--prod` | publish to production (otherwise preview-style) |
| `--minify`, `--optimize-assets`, `--split` | passthrough build flags |
| `--json` | emit the result as JSON |
| `list` | show the recorded releases |
| `rollback <id>` | publish a previous release again |

*Verified release flow:* the emitted `nova.manifest.json` (file hashes) is
checked against what landed on the target before the release activates; content
addressing means unchanged files are reused on `rollback`.

**Environments** — `nova.deploy.toml`:

```toml
[environments.production.vars]
API_URL = "https://api.example.com"
```

### 22.6 Security

**`nova security secrets|deps|all`**

| Option | Effect |
| --- | --- |
| `secrets` | scan only the working tree for credentials |
| `deps` | scan only dependencies and the lockfile |
| `--audit` | also run the package manager's dependency audit (network) |
| `--require-audit` | fail (exit 3) when the audit could not run |
| `--json` | emit the result as JSON |
| `--strict, --ci` / `--max-warnings <n>` | policy gating |

**Suppressions** live in `nova.toml` — they are deliberate, documented, and
expire:

```toml
[[suppressions]]
code = "NOVA-DEP-1002"
reason = "sharp needs its install script to fetch the prebuilt binaries"
expires = "2026-12-31"
```

### 22.7 Media (`nova media <pipeline>` — pipeline-first form)

**`media ladder <image>`** — responsive image ladder.

| Option | Effect |
| --- | --- |
| `--widths <list>` | widths in CSS px (comma separated) |
| `--formats <list>` | `avif`, `webp`, `jpeg`, `png` |
| `--quality <n>` | encoder quality 1–100 |
| `--retina` | also emit 2× variants |
| `--name <name>` | base file name of the generated set |
| `--subdir <dir>` | under `assets/` (default `images`) |
| `--json` | emit result as JSON |

**`media hls <video>` / `media dash <video>`** — adaptive streaming packages:
renditions (`--widths`), segment length (`--segment-seconds`, default 6), output
directory name (`--name`, under `assets/video/`, `--subdir`), `--json`.

**`media sprite <video>`** — hover-preview sprite sheet: `--frame-width 160`,
`--frame-height 90`, `--columns 6`, `--rows 5`, `--fps 1` sampling frame-rate,
name/subdir/json as above.

**`media audio <source>`** — audio conversion: `--preset mp3|ogg|m4a`,
`--bitrate 128k` (default) up to 320k, trim with `--start <s>` and
`--duration <s>`, stored under `assets/audio/`.

**`media model <file>`** — store a 3D model (GLB, glTF JSON, KTX 2.0) in the
hash-addressed `assets/models` store (F-56); pairs with
`nova add three --scaffold model-viewer` for islands (F-54).

**`media model-optimize <glb>`** — external-optimize stored model:

| Option | Effect |
| --- | --- |
| `--no-draco` | skip the Draco pass |
| `--texture-compress <fmt>` | transcode textures (`ktx2`, `webp`) |
| `--tool <cmd>` | use another tool executable (never bundled) |
| `--tool-arg <a>` | extra argument passed through (repeatable) |

**`media cutout <image>`** — background removal (MED-03), stored under
`assets/cutouts`, original kept (restorable):

| Option | Effect |
| --- | --- |
| `--adapter builtin-chroma` | built-in fill, no installs (even backgrounds) |
| `--adapter rembg` | pip-installed segmentation runtime |
| `--model / --tool / --tool-arg` | rembg adapter pass-through |

### 22.8 Assets

**`nova assets`** — manage the project asset index.

| Args / options | Effect |
| --- | --- |
| `list` (default) | the index with unused/duplicate detection |
| `--unused` / `--duplicates` | only unused / grouped duplicates |
| `--json` | emit the result as JSON |
| `import <file...>` | copy local files into the project assets |
| `--name <name>` | import: store one file under this name |
| `--subdir <dir>` | import: place under `assets/<dir>/` |
| `remove <path>` | refuse while referenced unless `--force` |

### 22.9 Tooling servers, updates, doctor

**`nova lsp`** — start the language server (JSON-RPC over stdio), for editors.
Header it serves: diagnostics, formatting (canonical serializer), hover,
completions, code actions wired to the same quick-fix pipeline.

**`nova mcp [--stdio] [--project <dir>]`** — MCP server for AI agents.

| Option | Effect |
| --- | --- |
| `--stdio` | serve the MCP protocol on stdio (the default) |
| `--project <dir>` | the project the tools operate on (default cwd) |

**`nova update`** — check the signed update manifest and (with `--apply`)
download and launch this platform's installer (F-76).

| Option | Effect |
| --- | --- |
| `--manifest <url>` | where to fetch the update manifest |
| `--public-key <file|pem>` | public key to verify the manifest signature |
| `--current-version <v>` | compare against this version |
| `--platform <os-arch>` | e.g. `windows-amd64` — resolves the installer asset |
| `--apply` | download and run (not just check) |
| `--allow-unsigned` | explicitly accept an unsigned manifest (audit trail) |
| `--json` | emit the result as JSON |

**`nova plugins list`** — list plugins, what each declares, and what has been
approved (the permission surface keeps everything explicit).

**`nova version` / `nova help`** — print the version / this command table.

---

## 23. CLI data model (files in and out)

| File | Written by | Read by | Purpose |
| --- | --- | --- | --- |
| `nova.project.json` | `init`, hand-edited | nearly every command | settings, contract point, realtime, theme, permissions |
| `nova.toml` | hand-edited | `security`, `diagnostics`, `check` | suppressions (code + reason + expiry) |
| `nova.deploy.toml` | hand-edited | `deploy`, `serve --env`, `dev --env` | environments and vars |
| `nova.contract.json` | `contract generate` | build/runtime checks | OpenAPI-backed route + shape contract |
| `nova.manifest.json` | `build`/`export` | `deploy`, `serve` | hash ledger of emitted files |
| `assets/**` | media pipelines, `assets import` | compiler/runtime | hash-addressed media and images |
| `dist/**` | `build`/`export` | `serve`, `preview`, `deploy` | exported site |
| `routes/<name>.<hash>.html` | `--split` builds | runtime navigation | per-route fragments |
| `nova.<hash>.js` | `--split` builds | runtime, cached | the shipped runtime |
| `runtime.json` (desktop) | packaging step | boot | sha256+version of vendored engine |

---

## 24. Typical end-to-end runs

```bash
# One flow building a deployable site from scratch:
nova new talon-site --template landing
cd talon-site
nova add three --scaffold model-viewer        # island, no install-scripts run
nova fonts add Inter --weight 400 --weight 700
nova contract generate openapi.json           # contract from our OpenAPI (gate reads)
nova media ladder assets-src/hero.png --widths 320,640,1200 --formats avif,webp
nova lint && nova fmt --check && nova a11y --strict
nova build --minify --optimize-assets --split
nova serve 4000 --outdir dist --revalidate '/posts/*=60' --ssr '/admin/*'
nova security secrets --strict
nova deploy --target vercel --prod --json
nova deploy rollback <release-id>

# Branch preview flow:
nova export --branch feature-hero --minify --split
nova preview --branch feature-hero            # serve + share the preview URL
nova deploy --prod                            # land it when reviewed
```

Each command's policy exit codes (0/1/2/3) chain cleanly in CI — e.g.
`nova check --ci && nova security all --ci && nova build` fails before deploy on
any policy-level issue.


---

# PART IV — ANIMATIONS · MEDIA · DRAG-AND-DROP (THE IN-DEPTH BREAKDOWNS)

The features people touch daily, at full depth: every animation affordance, every
image/video capability, and the complete drag-and-drop machinery of the visual
studio. Everything below is grounded in the shipped code and its tests.

---

## 25. Animations & motion — how `animation:` actually works

### 25.1 The motion document (where animations come from)

Animations are **not presets**. Nova has no hard-coded `fadeIn`; instead the
project declares an animation catalogue in `nova.project.json` under `motion`,
and components reference it by name. This means every animation on a site is
auditable, versioned, and validated at build time.

```json
{
  "motion": {
    "animations": [
      {
        "name": "fadeIn",
        "trigger": "load",
        "duration": 400,
        "easing": "ease-out",
        "keyframes": [
          { "offset": "from", "opacity": 0, "transform": "translateY(12px)" },
          { "offset": "to",   "opacity": 1, "transform": "translateY(0)" }
        ]
      }
    ]
  }
}
```

- `name` must be a valid CSS identifier (validated by `CSS_IDENT_RE`).
- `trigger` is one of **load, scroll, hover, click, focus** (`MOTION_TRIGGERS`);
  missing trigger defaults to `load`.
- The document is validated by `validateMotion()` (`@nova/motion`) and parsed in
  the project model / web-engine load path, so a broken document is a build
  diagnostic, not a silent no-op at run time.

### 25.2 Authoring: the `animation` attribute

Any element can carry one or more animation names:

```nova
view(class: "hero", animation: "fadeIn") { ... }
button(label: "Join", animation: "popIn 0.3s ease") { ... }   // name only
view(class: "row", animation: "fadeIn, slideUp") { ... }      // a list
```

`parseAnimationNames()` accepts comma/whitespace lists and deliberately drops
CSS keywords and time tokens (`"fadeIn 0.3s ease"` → `["fadeIn"]`), so durations
stay in the document where they belong. Names that are not declared in the
motion document are filtered out of `data-nv-anim` and raise the
`MOT_UNKNOWN_ANIMATION` warning — the build tells you the animation doesn't
exist instead of failing in production.

### 25.3 What gets compiled (and the five trigger kinds)

`compileMotionToCss()` emits real CSS, shaped by trigger:

| Trigger | Compiled to | Fires |
| --- | --- | --- |
| `load` | `[data-nv-anim~="name"] { animation: … }` | when the element first renders |
| `hover` | `:hover` | pointer enters |
| `focus` | `:focus` **and** `:focus-visible` | tab focus, either selector |
| `click` | `.nv-anim-play-<name>` class + runtime JS | click listener (`element.animate()`) |
| `scroll` | `.nv-anim-play-<name>` class + runtime JS | IntersectionObserver (threshold 0.15, fires once) |

Per definition the compiler writes:

- `@keyframes nv-kf-<name>` with offsets normalised to `%` (`from`/`to` are
  accepted), per-keyframe `animation-timing-function` supported.
- A sanitised `animation:` shorthand — `nv-kf-<name> duration easing delay
  iterations direction fill` — so arbitrary author CSS can never slip in.
- **Reduced motion guard:** every animation is wrapped with
  `@media (prefers-reduced-motion: reduce) { … animation: none !important }`,
  so users with the OS setting never get motion. This is automatic, not opt-in.

### 25.4 Timing and easing options (the full list)

| Option | Values | Default |
| --- | --- | --- |
| `duration` | `400` (ms number) or `"400ms"` / `"0.4s"` | required-ish |
| `delay` | number or CSS time string | `0` |
| `easing` | any CSS easing (`ease`, `linear`, `ease-in-out`, `cubic-bezier(…)`) | `ease` |
| `iterations` | number or `"infinite"` | `1` |
| `direction` | `normal` / `reverse` / `alternate` / `alternate-reverse` | `normal` |
| `fill` | `none` / `forwards` / `backwards` / `both` | `none` |
| keyframe `easing` | per-keyframe override | — |

Only `click`/`scroll` need the runtime: `compileMotionToWaapi()` +
`compileMotionRuntime()` emit a small inline script driving clicks and the
IntersectionObserver; load/hover/focus reduce to pure CSS. `motionNeedsRuntime()`
emits JS only when required, so a load-only project ships zero motion JS.

### 25.5 Performance guardrails on motion

`COMPOSITOR_FRIENDLY_PROPERTIES` = `transform`, `opacity`, `filter`,
`backdrop-filter`, `color`, `background-color`, `border-color`. A keyframe that
touches *anything else* (layout-triggering properties like `width`, `top`,
`margin`) emits the `PERF_EXPENSIVE_ANIMATION` (NOVA-PERF-9002) warning — you
can still use it, but the build names the cost.

**Covered by tests:** `tests/mot01_motion.test.ts` (triggers hover/focus, name
parsing, unknown-name filtering, document round-trip), plus design-system and
dialog suites asserting the compiled classes.

---

## 26. Image features (every capability, exactly)

### 26.1 The responsive image ladder (`nova media ladder`)

Defaults in `@nova/media`'s image worker (`DEFAULT_LADDER_CONFIG`):

| Setting | Default | Notes |
| --- | --- | --- |
| widths | **320, 640, 768, 1024, 1280, 1920** | widths above the source width are skipped (never upscale); a tiny source still yields one variant at the first width |
| formats | **avif, webp, jpeg, png** | all requested formats are encoded per width |
| quality | **80** (avif/webp/jpeg) | overridden by `--quality <n>` |
| fit | `inside` | aspect ratio preserved |
| retina (`--retina`) | adds 2× of each width | e.g. 640px design → also a 1280w |

Outputs, per generated set:

- **Hash-addressed files** `assets/images/<name>-<width>w.<ext>` — identical
  bytes replay to the identical path, which is what makes deploys reuse
  previously uploaded variants and cache-invalidation exact.
- **`srcset`** strings per format (`path 320w, path 640w, …`).
- **A ready-to-paste `<picture>`**: `<source type="image/avif">` and
  `<source type="image/webp">` ahead of a `<img loading="lazy">` fallback that
  carries intrinsic `width`/`height` — the anti-CLS contract.
- Flags on the command: `--widths`, `--formats`, `--quality`, `--retina`,
  `--name`, `--subdir`, `--json` (machine-readable report).

### 26.2 LQIP — the built-in image placeholder

Every image can carry a **Low-Quality Image Placeholder**, generated
automatically:

- a ~20px-wide JPEG blur (quality 40) inlined as a `data:` URI, and
- a 1×1-sampled **dominant colour** as `#rrggbb`.

In builds the LQIP is emitted as the `<img>`'s `background-image` layered over
`background-color:<dominant-color>`, so a slow connection shows an in-focus
miniature of the photo in the page's own palette instead of a grey box, which
then dissolves into the real source when it lands. The studio's media menu has
a **"LQIP: on"** toggle that (re)generates placeholders on demand via
`POST /__nova_api/media/lqip`.

### 26.3 The asset index (`nova assets`)

- `list` shows the index with **unused** and **duplicate** detection (`--unused`,
  `--duplicates`, `--json`), so dead media can be pruned before a release.
- `import` (`--name`, `--subdir`) copies files into the hash-addressed store.
- `remove` **refuses while the asset is referenced** (`--force` overrides) —
  deleting a used hero image by accident is a CLI error, not a broken deploy.

### 26.4 In-language image behaviour

```nova
image(src: "assets/images/hero.avif", alt: "Product on a desk")
```

- `alt` is accessibility-enforced (`NOVA-LANG-2006` warns when missing; an
  explicit `alt: ""` marks a decorative image intentionally).
- `<picture>` markup and lazy loading come from the ladder flow above; the
  compiler keeps `width`/`height` on the element to reserve layout space.
- 3D models are a separate store (`assets/models`) — see §13.5.

---

## 27. Video features (every capability, exactly)

### 27.1 Adaptive streaming — HLS and MPEG-DASH

`nova media hls <video>` / `nova media dash <video>`:

- **Rendition ladder (defaults):** 1920 × @5000 kbps, 1280 × @2800, 854 × @1400,
  640 × @800 kbps. Renditions **wider than the probed source are dropped**
  (never upscaled); bitrates interpolate quadratically with a floor of
  150/300 kbps — small clips don't get absurdly high bitrate presets.
- **Segments:** 6 s default (`--segment-seconds <n>`).
- **Outputs:** `assets/video/<name>/master.m3u8` (HLS) or `manifest.mpd` (DASH),
  plus rendition folders — the streaming-side mirror of the image ladder's
  content-addressing.
- **Player markup is generated for you:**

  ```html
  <video controls playsinline>
    <source src="assets/video/clip/master.m3u8" type="application/vnd.apple.mpegurl">
  </video>
  ```

  (DASH uses `application/dash+xml`). By design the generated element is
  **no-autoplay** — user-initiated playback only, `controls` + `playsinline`
  always on.

### 27.2 Poster frames

`video.poster` (or via the studio) extracts a frame with FFmpeg at `<t>`
seconds (`--at`), default format `jpg`, stored as
`assets/media/<stem>-frame-<t>s.<ext>`, then referenced as `poster:` so the
player shows a real frame before the first byte of video loads. Extension is
sanitised (`sanitizeExtension`) — the poster path cannot escape the media dir.

### 27.3 Hover-previews — the sprite sheet

`nova media sprite <video>` samples ~1 fps of stills (both configurable) into a
**grid image** (defaults: 160 × 90 frames, 6 columns × 5 rows) stored as PNG
under `assets/video/`, plus a `.nova-sprite` CSS rule with the
`background-position` math. Hover-preview islands scrub that sprite instead of
playing the video — a row of N clips costs one `fetch()` of the sprite instead
of N media decodes. Defaults overridable via `--frame-width`, `--frame-height`,
`--columns`, `--rows`, `--fps`, `--name`, `--json`.

### 27.4 Audio

`nova media audio <source>` — convert to `mp3` (default), `ogg` or `m4a`,
bitrate `--bitrate` (128k default up to 320k), trim with `--start` /
`--duration`, stored under `assets/audio/`. Works from an audio file **or the
audio track of a video**.

### 27.5 Background removal — the two cutout adapters

`nova media cutout <image>` removes backgrounds and writes the result under
`assets/cutouts` while **keeping the original** (restorable at any time).

| Adapter | What it is | Scope / honesty |
| --- | --- | --- |
| `--adapter builtin-chroma` | fully built-in chroma fill; **zero installs, zero network** | works when the background is even/flat — studio shots, plain tables, green-screen product photos. Hard/real-world backgrounds are outside its contract. |
| `--adapter rembg` | shells out to a pip-installed segmentation runtime (`--model`, `--tool`, `--tool-arg` pass through) | handles busy backgrounds; the external model is user-owned (not bundled), which is what keeps Nova's install offline-safe. |

The cutout is produced once and content-addressed like every other asset, so
re-running `cutout` on the same source is free.

---

## 28. Drag-and-drop — the complete breakdown

The visual studio's drag-and-drop ("visual synchronisation") is a **two-sided
protocol** between the *preview canvas* (a live rendered page) and the *studio
shell* (palette + tree + inspector). The contract: whatever you drag **ends
with a serialised `.nv` write-back**, so the source file and the canvas can
never disagree.

### 28.1 Sides

**Side 1 — the canvas (`initDraggableElements`, `@nova/web-engine` studio bridge):**

- Every element carrying `data-nova-id` is marked `draggable="true"` — **except**
  the root element and anything with `data-nova-action` / `data-nova-submit`:
  buttons with actions stay clickable first-class, not draggable.
- `dragstart` stores the node id (also on `text/plain`), sets
  `effectAllowed = "move"`, and posts `nova:canvas_drag_start` to the studio.
- `dragover` resolves the drop target with `findNovaTarget()` (walks up to the
  nearest `data-nova-id` ancestor) and decides the **drop position by geometry**:
  - hovering a *container* (`data-nova-component`, `div/section/main` — or any
    element Nova knows is a container) taller than 60 px with the pointer
    between 25–75 % of its height → **`inside`** (drop as a child);
  - pointer in the top half of the element → **`before`** (insert as a
    preceding sibling);
  - bottom half → **`after`**.
- **Governance/validation happens here:** dropping a node **onto itself or
  inside its own subtree is rejected** (`closest('[data-nova-id="…"]')` check) —
  the DOM cannot be wrapped inside its own child, and the studio cannot build a
  `.nv` file that says otherwise.
- Visual feedback: `updateDropIndicator()` renders either a dashed cyan box
  (inside) or 2 px lines (before/after) via the transient
  `<div id="__nova_drop_indicator">` overlay.

**Side 2 — the studio (palette + tree):**

- **Palette insert** — ~20 built-in buttons (`+ Heading`, `+ Text`, `+ Button`,
  …) plus one per custom component in the project are `draggable` with
  `startPaletteDrag(event,'View')` etc., setting
  `activeDrag = { type: 'palette_insert', elementType }` with
  `effectAllowed = "copy"` (it creates; it doesn't move).
- **Tree move** — every tree node is `draggable` (`startNodeDrag`, type
  `node_move`) except the document root; a CSS class visibly marks `.dragging`
  (why you're moving).
- The tree computes the **same before/after/inside geometry** with the same
  25–75 % ratio rule, showing `.drop-before` / `.drop-after` / `.drop-inside`
  classes with the format `data-drop-pos` — identical semantics on both sides,
  because they're the same rule twice.

### 28.2 The drop → write-back pipeline (what actually happens when you let go)

`handleDropAction(drag, targetId, position)`:

1. **palette_insert:** `createElementNode(type)` builds a component node from
   the element prefab list (id, starter style, sensible auto-children for
   `list/table/row/if/for`; custom components instantiated with no children).
2. **node_move:** guarded — moving a node onto itself, onto the root, or into
   its own subtree is rejected (the same guard as the canvas, enforced twice).
3. The change is turned into a **document operation**:
   - `insert_child` (parentId + child + index; falls back to the root document
     when the target isn't a container), or
   - `move_node` (target → newParent + sibling index adjustment).
4. `applyOp` POSTs it to **`POST /__nova_api/operation`**. The server
   normalises the op to a `DocumentOperation`
   (`insert-node` / `move-node` / `set-property` / `set-style` / `remove-node`)
   and applies it to the **current in-memory document**
   (`activeDoc.applyOperation(op)`).
5. On success the document is **re-serialised to canonical form**
   (`printNovaComponent`), and `persistProjectFile(entryFilePath, newSource)`
   writes the file — **the same serializer as `nova fmt`** — then hot reload
   and re-index kick in, and the studio refreshes the tree, inspector and code
   editor (`loadEditorSource()`).
6. On failure the server returns **HTTP 400 with `SYNC_MISSING_MAP`** —
   "the visual edit could not be mapped onto the current source" — and the
   source is left untouched. A glitchy drag can *not* corrupt the file; the
   worst case is an error you can see.

This is the round-trip guarantee: **canvas = document model = `.nv` file.**
There is no editor text buffer to keep in sync; the source of truth is the
model, and the text file is its serialisation.

### 28.3 Selection and inline text editing (part of the same bridge)

- Click (capture phase) selects the node under the pointer: the overlay
  updates, `nova:select` is posted, and the selection survives reloads via
  `sessionStorage["__nova_selected_id"]`.
- **Double-click enters inline text editing** (temporary `contenteditable` in
  the canvas); on blur/change it posts `nova:text_change`, which flows through
  the same `set-property` op → serialise → write-back pipeline as a drag.
- Studio keyboard shortcuts orbit this: `Ctrl+S` save, `Ctrl+Z/Y` undo/redo,
  `Ctrl+\` cycles the view (code/preview modes), `Escape` dismisses overlays
  (media menu, dialogs). (Canvas drag itself is pointer-only today; keyboard-
  based reordering is a known future item, not shipped.)

### 28.4 How the pipeline is pinned by tests

- **Unit/regression (`tests/regression.test.ts`, DND-01/02/03):** the bridge
  script contains `__nova_drop_indicator`, `initDraggableElements`, and all
  four `nova:canvas_*` messages; the studio HTML contains the draggable palette
  buttons (`startPaletteDrag(event,'View'|'Text'|'Button')`), the
  `.drop-before/.drop-after/.drop-inside` classes, `startNodeDrag`,
  `handleDropAction`, `findParentAndIndex`, `nova:canvas_drop`; and the dev
  server applies `move-node` reorders.
- **E2E (`e2e/drag-drop.spec.ts`):** a palette drag of `+ Heading` onto a tree
  node must (a) increase the model's `heading` count in `/__nova_api/project`
  and (b) **land in `src/index.nv`** — the write-back is scripted end-to-end;
  and a tree reorder via raw `dragstart/dragover/drop` `DragEvent`s (center of
  the row = `inside`) must show the moved node as a child **in both the model
  and the `.nv` source**.

### 28.5 The DnD contract at a glance

```
palette drag (copy)          tree/canvas drag (move)
        │                            │
   activeDrag {type}          activeDrag {nodeId}
        └────────────┬───────────────┘
                     ▼
        drop target + position  (inside | before | after)   ← geometry + guards
                     ▼
          handleDropAction → document op
        (insert_child / move_node)
                     ▼
       POST /__nova_api/operation
                     ▼
     applyOperation(in-memory document)
                     ▼
    printNovaComponent (serializer) → persist
                     ▼
   written .nv (canonical) → hot reload → re-index
                     ▼
   tree + inspector + code editor refresh
```

Failure at any mapped step leaves the file byte-identical and reports
`SYNC_MISSING_MAP`; success makes the canvas, model and disk agree on the same
canonical source.


---

# PART V — WHERE YOU CAN EDIT THE CODE (EVERY AUTHORING SURFACE)

Same conclusion as everywhere else in Nova: **the `.nv` source file is the only
truth, and every surface that edits it ends at the same serializer, the same
diagnostics, and the same file write.** Here are all the places you can edit,
with exactly what each one is, what it offers, and what it does when you type.

```
IF CODE IS EDITED BETWEEN…
└── SURFACE 1 — Studio code editor (in-app, split/full)
    · GET /__nova_api/source (3-way tracked by baseHash)
    · POST /__nova_api/source (parses + validates BEFORE write)
    · live analysis (POST /__nova_api/analyze, 300ms debounced)
    · conflict detection (409 → three-way merge UI)
└── SURFACE 2 — the Canvas (visual editing)
    · drag-and-drop / inline text / inspector tabs
    · every change → POST /__nova_api/operation → applyOperation
    · final printNovaComponent → .nv file write (undo + journal)
└── SURFACE 3 — editors/vscode (Nova Tools extension)
    · .nv file association, TextMate highlighting, file/icon theme
    · LSP: diagnostics on didChange, QuickFix, hover, completion, format
└── SURFACE 4 — CLI tools
    · nova fmt (canonical serialization) · --check = dry-run
    · nova fix --apply (quick-fix journal with risk classes)
    · nova check --watch (feedback on every save)
    · nova lsp (full language server in your own editors)
└── SURFACE 5 — nova mcp (AI agents)
    · nova_apply_edit (atomic, journaled, expectedTextHash guard)
    · nova_fix / nova_undo / nova_read_source / nova_search
└── SURFACE 6 — templates & scaffolds
    · nova init --template classic|blank|landing|blog
    · nova add <pkg> --scaffold <island>
```

---

## 29. The Studio code editor (built-in)

### 29.1 Where the editor lives

The studio (`nova dev` → studio page, or the desktop app) has three view modes:

- **`Ctrl+1` — Code** bar only;
- **`Ctrl+2` — Browser** bar only;
- **`Ctrl+3` — Code + Browser** (the default on open): the `.nv` source in one
  bar and the live preview in the other;
- **`Ctrl+\`** cycles canvas → split → code.

| Mode | What you see |
| --- | --- |
| **Canvas** | the live preview + tree/inspector; no code |
| **Split View** | canvas (capped at 50% width) **and** the code editor side-by-side — drag on the left, watch the source change on the right |
| **Code Editor** | full-screen code editing: syntax-highlighted source, line numbers, live diagnostics, per-component file switcher |

In code mode, **`Ctrl+S`** saves (dirty indicator shows when unsaved), and
**Tab** inserts 2 spaces (never a literal tab).

### 29.2 The studio terminal (bottom panel)

A VS Code-style **Terminal** panel is docked at the bottom of the studio:
press **`Ctrl+`+backtick** (the ` key) to toggle it, or drag its top edge:
mouse up shrinks it, mouse down grows it (24% of the
viewport by default, clamped 96 px–70% vh). Inside:

- commands run in a shell (cmd.exe on Windows, /bin/sh elsewhere), **one
  short-lived process per command**, inside the project directory;
- **`cd` moves the session working directory persistently** (like a shell:
  type `cd src`, later commands run there); a bare `cd` resets to the project
  directory;
- up/down arrow keys walk command history, **Clear** removes the output, and
  **Esc** clears the input line;
- the panel is **capability-gated** like every other mutating studio surface
  (§4.1), and a hung command is killed after 120 s.

### 29.2 Reading the source (load, not imitate)

`GET /__nova_api/source?component=X` returns `{ source, hash, fileName,
componentName, version }`. The returned **hash is stored as `editorBaseHash`**
— a three-way merge marker used by every save. The editor re-loads disk truth:

- when you first enter split/code view,
- when you switch components in the file dropdown,
- **after every visual operation** (drag-and-drop, inspector edits) — the code
  pane re-fetches from disk instead of diff-patching its buffer, so tool-driven
  writes always land in the code view correctly,
- after undo/redo.

### 29.3 Saving (the gated write pipeline)

`POST /__nova_api/source` with `{ source, component, baseHash }`:

1. **Capability-gated** — mutating endpoints require an `x-nova-capability`
   token; plain HTTP writes on the preview server can't touch sources.
2. **Never blindly overwrites the entry file**; resolves `<Component>.nv` or
   `src/<Component>.nv`.
3. **Three-way sync against baseHash** (the edit could race another writer):
   - disk unchanged since you loaded → just write;
   - *you* didn't touch the editor but the disk changed → **adopts the disk
     version** (`adopted: true`);
   - *both* edited → the save **returns HTTP 409** with `base / ours / theirs /
     merge` payloads and the conflict UI opens: **mine / theirs / merged**
     three-way buttons, plus a manual revert.
4. **Parses + validates the new source before writing** — a source that breaks
   the grammar is rejected with blocking errors, not saved.
5. On success: `persistProjectFile`, document reload, cache invalidation and
   `notifyUpdate()` → **hot reload of the preview**.
6. Live analysis: while you type, a 300 ms-debounced `POST
   /__nova_api/analyze` runs the parser and updates the "N Errors" badge, the
   footer's first-error line and the editor gutter markers — no save required
   to see diagnostics.

---

## 30. The canvas surfaces (visual editing that writes code)

All of these share **one write pipeline** — `POST /__nova_api/operation` →
`applyOperation` on the in-memory document → `printNovaComponent` canonical
serialisation → `.nv` file write → hot reload (§28.2) — and therefore always
keep the source canonical and diffable:

| Surface | What it edits | Under the hood |
| --- | --- | --- |
| **Drag-and-drop** (palette → canvas, tree reorder, canvas drag) | structure/layout | `insert_child` / `move_node` ops |
| **Inspector → Properties tab** | class, id, attributes, styles | `set-property` / `set-style` ops |
| **Inspector → State & Props tab** | state and prop declarations | `set-property` ops |
| **Inspector → Timeline tab** | keyframe/trigger edits for animations | motion document ops |
| **Inspector → Motion tab** | animation doc names/triggers | motion document ops |
| **Inspector → Theme & Tokens tab** | theme preset/token values | manifest/settings ops |
| **Double-click inline text** (`nova:text_change`) | content strings | `set-property` on the text leaf |

Every mutation is **journaled** (Ctrl+Z/Y undo/redo), and the code editor
refreshes from disk after each one — so visual edits and hand edits never
fork.

---

## 31. The VS Code extension (`editors/vscode`, "Nova Tools")

- `.nv` is registered as its own language ID `nova` (file association, custom
  file icon via `nova-icons`, `language-configuration.json` for brackets etc.)
  and shipped with a TextMate grammar (`source.nova`) for instant highlighting
  without the server.
- **Runs the real language server:** `Nova: Start LSP` launches `nova lsp` over
  stdio (configurable `nova.lsp.command/args/enabled`; per-test capabilities
  synchronise full document with `didChange`, incremental change events, save
  notifications, diagnostics push). That gives you:
  - diagnostics on edit (same codes as `nova check`),
  - **QuickFix** `CodeActions` (`isPreferred` markers respected),
  - hover, completion and definition,
  - formatting (`textDocument/formatting`) over the LSP server itself.
- Two integrated commands: **Nova: Open Studio** and **Nova: Start Dev Server**
  (with configured port and studio URL).
- Installable via the prebuilt `nova-tools-1.0.0.vsix` in `editors/vscode/`.

The principle: **the extension does not reimplement the language.** It voices
the single compiler; the LSP provably publishes the same diagnostics
(`tests/lsp.test.ts`).

---

## 32. CLI tools that edit code

| Command | What it writes | Guardrails |
| --- | --- | --- |
| `nova fmt` | re-serializes every parseable `.nv` via the canonical printer | `--check` = dry run; unparseable files untouched; ≤2000 files |
| `nova fix --apply` | quick fixes for the diagnostics | dry-run first (default), `--include-review` covers risk-class fixes, `--max-fixes` caps writes |
| `nova lint --fix --apply` | lint-resolution writes | journaled (tests assert the journaling) |
| `nova check --watch` | read-only feedback on every save | chokidar with 200 ms debounce |
| `nova lsp` | full stdio language server | the same editor-side surface the VS Code extension uses |

---

## 33. `nova mcp` — agentic edits (atomic, journaled, gated)

The MCP server exposes the first-class write tools for AI agents:

- `nova_apply_edit` — character-offset edits that are **atomic, journaled, and
  inverted on failure**, with an `expectedTextHash` guard (a stale agent can't
  clobber edits made since it read the file).
- `nova_fix` — apply quick fixes from diagnostics.
- `nova_undo` — undo a previous tool write (inverse edits).
- Read-side companions: `nova_diagnose`, `nova_explain`, `nova_read_source`,
  `nova_search`.
- All writes confined to the **project root** directory — an agent pointing at
  the wrong folder can't reach outside the project.

---

## 34. Source bootstraps

- `nova init <name> --template classic|blank|landing|blog` — starter `.nv`
  files, manifest, assets per template (`TEMPLATE_NAMES` in the CLI).
- `GET /__nova_api/snippets` / `POST /__nova_api/snippet` — library snippets
  for canned snippets (inserted with the toast-guarded
  `insertLibrarySnippet()` flow).
- `nova add <pkg> --scaffold <name>` — writes `src/islands/<name>.ts` already
  importing the package (a code write, but never a package script).

---

## 35. How edits propagate (hot reload, all surfaces)

- `nova dev` watches the project with `fs.watch … recursive`, feeding
  `server.notifyUpdate(filename)` with a 100 ms debounce for `.nv` and config
  changes.
- The watcher **skips pure studio-internal writes** (`lastInternalContent`)
  after its own immediate writes, which prevents feedback loops.
- Studio also owns an asset watch via `GET
  /__nova_api/assets/watch` (EventSource) so media/index changes refresh live.
- In practice: save in VS Code → the studio preview reloads; drag in the
  studio → the VS Code file updates; both write canonical serialization to the
  same file, so no merge conflicts between user and tool **except** the
  explicit 409 three-way UI above.

*(The engine-level "editing session" of Studio always keeps one active document
in memory, so all surfaces compose — hand files red from disk force the whole
loop, including the code editor's baseHash, to line up.)*


---

# PART VI — PROJECT ANATOMY & WORKING ON NOVA ITSELF

The last two gaps: what a finished Nova project actually looks like on disk,
and the commands used to *build and verify Nova itself* in this repository.

---

## 36. Anatomy of a Nova project on disk

`nova init talon-site --template landing` produces (exact shape):

```
talon-site/
├─ nova.project.json          the manifest: name, theme/themePreset/themeTokens,
│                              "contract": "nova.contract.json", "realtime": {…},
│                              motion document ("motion": { "animations": [...] }),
│                              permissions/approvals
├─ nova.toml                  policy: [[suppressions]] (code + reason + expiry)
├─ nova.deploy.toml           deploy environments + vars
├─ src/
│  ├─ index.nv                the entry component (root page)
│  ├─ <Page>.nv / <Card>.nv   one component per file
│  └─ islands/                agent-sk scaffolds live here (e.g. model-viewer.ts,
│                              three.js islands importing added packages)
├─ assets/
│  ├─ images/                 hash-addressed ladder output: <name>-<w>w.avif|webp|…
│  ├─ video/                  HLS/DASH renditions, sprites, poster frames
│  ├─ audio/                  mp3/ogg/m4a conversions
│  ├─ models/                 GLB/glTF/KTX 2.0 hash store
│  ├─ cutouts/                background-removal results (original kept elsewhere)
│  └─ fonts/                  self-hosted families
├─ index/ (project asset index)   references: every asset → where it's used
├─ openapi.json               (optional) your backend contract input
├─ nova.contract.json         generated from openapi.json by `nova contract generate`
└─ dist/                      build/export output (default), runtime target for serve
    ├─ nova.manifest.json     the hash ledger (SHA-256/size/kind per file)
    ├─ routes/<name>.<hash>.html   (with --split)
    └─ nova.<hash>.js         the shipped cached runtime (with --split)
```

Rules the layout bakes in:

- **One component per `.nv` file**; the entry is conventionally `src/index.nv`.
- **Media paths are content-addressed** — rerunning a media pipeline on the
  same source bytes writes nothing new (idempotent, cache-friendly); renaming
  happens only through the asset index.
- **Everything referenced is indexed** — `nova assets remove` checks the
  reference graph before deleting.
- **The manifest is the receipt.** `nova.manifest.json` is what `deploy`
  verifies, diff-against-last-release, and what `rollback` reuses.

---

## 37. Working on Nova itself (repo commands)

The commands used in this workspace to build and verify the platform:

| Goal | Command | Notes |
| --- | --- | --- |
| Typecheck everything | `npx tsc --noEmit` | gate before any commit |
| Unit/integration | `npx vitest run` | current: 118 files, 1526 passed / 3 skipped |
| E2E | `npx playwright test` | 28+ scenarios, incl. drag-and-drop write-back |
| Build all packages | `pnpm -r run build` | tsc per package |
| Rust gate | `cargo test && cargo clippy --all-targets` | kernel tests (21) + style |
| Build Crafts addon (Windows) | `rustup run stable-x86_64-pc-windows-msvc cargo build --release --features addon` then `node scripts/stage-addon.cjs` (in `packages/language-kernel-rs`) | copies `target/release/nova_language_kernel.dll` → `nova.node` (gitignored) |
| Language bench | `node bench/perf-budget.mjs` | `--language-only` narrows to the language slice |
| Local CLI without install | `node packages/cli/dist/bin.js --help` | the `nova` binary is the same file |

Repo conventions (the unbreakable ones):

- **Never leave `tmp-*` files at the repo root** — the parity fixture collector
  walks directories starting with `tmp-` and fails on stray artifacts.
- **Commit hygiene:** `git -c core.safecrlf=false add -A` on Windows (LF in
  repo, CRLF in worktree).
- **Kernel parity is inviolable:** every change to the Rust lexer must pass the
  parity corpus (identical tokens, identical diagnostics) against the TS
  engine, plus the type-table contract for the NAPI wire.
- **Diagnostics start from `@nova/diagnostics`** — codes live in one place so
  the CLI, LSP, SARIF and MCP agree.
- **Packages never run install scripts** through Nova's own tooling — that
  exception is how `sharp`-style binaries stay out of the trust path.

Where the roadmaps live: `docs/FEATURE_PLAN.md` (F-codes), the
`FRONTEND_*` series (frontend/GUI future), `docs/PERFORMANCE_BUDGET.md`
(the budget ledger), and `docs/NOVA_SYNTAX_SPEC.md` (the canonical grammar).


---

# PART VII — HOW NOVA WAS BUILT (STACK, LIBRARIES, PER-FEATURE TECHNIQUES)

The architecture document: exactly which languages, libraries, binaries and
build techniques produced each feature — verified from the manifests and code,
not aspirational.

---

## 38. The stack, in one page

| Layer | Technology | Version/basis |
| --- | --- | --- |
| Implementation language | **TypeScript** | `^5.8.0` (strict mode across all packages) |
| Module system | CommonJS emitted by plain `tsc` | no bundler needed for first-party code |
| Runtime | **Node 24** (floor 20 in packaging) | pinned in CI and `runtime.json` verification |
| Workspace | **pnpm 11.7.0**, `packages/*` only | `apps/desktop` and `editors/vscode` deliberately excluded from the workspace |
| Language engine (2nd) | **Rust** (edition ≥ stable toolchain) | `napi 3.6.13` (`napi3`, serde-json) optional behind `addon` |
| Desktop shell | **Tauri 2** (Rust, not Electron) | `tauri-build 2`, release profile `lto`, `opt-level "s"`, stripped |
| Bundling (user islands) | **esbuild 0.27/0.28** | runtime dep of `@nova/bundler`; bundles user TS/TSX for the page |
| Images | **sharp 0.35** (libvips bindings) | raster resize/convert, sprite sheets, chroma cutout |
| SVG | **svgo 3.3** | optimization preset-default |
| Raster→vector | **@neplex/vectorizer** | SVG trace pipeline |
| Video/audio | **FFmpeg** (external binary, resolved from `PATH`) | spawned with argument arrays everywhere — never a native JS binding |
| Background removal | built-in **sharp chroma** or pip-installed **`rembg` CLI** | `execFile` into a tmpdir; Nova never bundles the model |
| File watching | **chokidar 3** | `nova check --watch`, dev server asset watch |
| Config parsing | **smol-toml** | `nova.toml` suppressions, `nova.deploy.toml` |
| Tests | **vitest ^5** (node env), **Playwright ^1.64** (channel: chrome) | 9 e2e specs, workers=1 |
| CI | GitHub Actions | `ci.yml` (build/typecheck/test/secret scan) + `desktop.yml` (installer) |
| UI framework for studio/compiled pages | **none** | hand-rendered template strings inside `@nova/web-engine` — React/Vue/Svelte exist nowhere in the repo |

Deliberate deps-philosophy: `@nova/core`, `@nova/language`, `@nova/motion`,
`@nova/project-model`, `@nova/testing`, `@nova/diagnostics` (only `smol-toml`),
and the VS Code extension carry **zero third-party runtime dependencies** —
pure std + workspace imports. Third-party code is only allowed where a
fundamental capability needs it (sharp/FFmpeg/esbuild/chokidar/smol-toml).

---

## 39. Dependency ledger (every package, exactly)

| Package | Runtime deps |
| --- | --- |
| `@nova/language` | (none) |
| `@nova/core` | (none) |
| `@nova/motion` | `@nova/diagnostics` |
| `@nova/project-model` | `core`, `diagnostics`, `motion` |
| `@nova/testing` | `language`, `project-model` |
| `@nova/bundler` | `core`, **esbuild** |
| `@nova/media` | `core`, **sharp**, **svgo**, **@neplex/vectorizer** |
| `@nova/web-engine` | `assets`, `bundler` (+esbuild), `core`, `diagnostics`, `language`, `media`, `motion`, `project-model` |
| `@nova/cli` | workspace `coffee`-group (language, core, bundler, media, diagnostics, project-model, assets) + **chokidar**, **smol-toml** |
| `@nova/language-kernel-rs` | Rust crate-only (`serde_json 1`; optional `napi`/`napi-derive` 3.6.13 + `napi-build 2.6.0`) |
| `editors/vscode` | (none — ships grammar, icons, LSP bootstrapping) |
| `@nova/desktop` | devDep `@tauri-apps/cli 2`; Rust: `tauri 2`, `serde_json 1` |

`pnpm`'s `allowBuilds` marks only `esbuild` + `sharp` permitted to run their
build scripts at install time (that exception is what the security scanner's
`NOVA-DEP-1002` policy verifies/pins); everything else runs scriptless.

---

## 40. How each feature was actually implemented

| Feature | Built with | Technique |
| --- | --- | --- |
| Lexing/parsing (`@nova/language`) | pure TS, no deps | hand-written scanner over UTF-16 units; error-recovering recursive-descent parser |
| Serializer (canonical `.nv`) | pure TS | the only printer both visual edits and `nova fmt` share — one source of canonical truth |
| ARIA & hygiene analysis (`@nova/language`) | pure TS | token/AST walkers surface 2005/2006 without polluting parse output |
| Rust kernel (`language-kernel-rs`) | Rust + napi | `cdylib + rlib` crate; parity CLI binary `nova-language-kernel` (`src/main.rs`, stdin→JSON); `addon` feature compiles `load_node.rs` JSON + `Int32Array` zero-copy wire; loader (`index.js`) with CLI fallback |
| Compile to HTML/CSS (`@nova/core`) | pure TS | recursion over `NOVA_ELEMENT_CATALOG`; reactive attributes encoded as `data-nova-*`; unknown tags structurally impossible |
| Browser runtime (`@nova/web-engine`) | hand-written TS emitting vanilla JS | `data-nova-*` diffs, form validation, query cache, optimistic queue, route cache — plain standard JS at run time, no framework |
| Studio (visual editor) | template strings → static HTML + inline JS | three view modes (canvas/split/code), editor with highlight overlay + debounced live analysis, Inspector tabs, tree DnD — all real DOM work, not a UI framework |
| Drag-and-drop bridge | two postMessage surfaces (canvas ↔ studio) | geometry-based drop positioning, guards, `DocumentOperation` op application to in-memory doc + serialization write-back |
| Media pipelines | `@nova/media` on a worker thread | `sharp` raster ops, FFmpeg spawn with progress parsing (`time=`), rembg/chroma cutout adapters — codec work stays external |
| Fonts | `@nova/font-catalog` in web-engine | families + weights self-host into assets via CLI |
| Dependency supply chain | `@nova/cli` packages + policy | no install-script execution, capability list, deterministic lockfile handling |
| Asset index & watching | `@nova/assets` + **chokidar** | token-file index, reference graph, refused removals; watch feeds the dev server |
| Update channel | CLI + Tauri + node scripts | Ed25519-signed manifests with per-platform installer resolution |
| Desktop shell | **Tauri 2** (no Electron anywhere) | Rust `main.rs` spawns the vendored Node + esbuild-bundled sidecar (`package-runtime.mjs`), SHA-256 `runtime.json` boot gate |

---

## 41. The build & verification pipeline

### 41.1 TypeScript side (all packages)

- Each `packages/*` is built by plain `tsc` (`pnpm -r run build`) — **no
  bundler in the build** / dist has relative workspace imports resolved by
  pnpm links.
- `npx tsc --noEmit` is the gate at root and per-package (`typecheck`).

### 41.2 Rust side (kernel and desktop)

```
cargo test                      # kernel tests (win test output k=21)
npx cargo build                  # dev kernel binary
rustup run stable-x86_64-pc-windows-msvc cargo build --release --features addon
node scripts/stage-addon.cjs     # target/release/nova_language_kernel.dll → nova.node
```

The **addon feature is optional by design**: the default build is a pure-Rust
`rlib` + the `nova-language-kernel` CLI binary — that binary is the loader's
fallback so the flag never breaks machines without a compiled `nova.node`.

### 41.3 Test pipeline

- Root `vitest.config.ts`: node environment, `fileParallelism: false`,
  `dist/`/`e2e` excluded, source aliases for every `@nova/*`.
- `playwright.config.ts`: `testDir ./e2e`, **workers 1**, `channel: "chrome"`
  (uses the system Chrome, no browser download step).

- CI (``.github/workflows`):
  - **ci.yml** — pnpm frozen install → build → typecheck (root + packages) →
    vitest → Action-based secret scan.
  - **desktop.yml** — unsigned installer per PRs; manual variant requires
    signing cert + Ed25519 update-key secrets (the current external blockers
    behind those repos missing them).

### 41.4 Desktop packaging (the engine jar)

- `apps/desktop/scripts/*.mjs`: downloads a pinned Node dist, records
  sha256 into `runtime.json`, copies the bundled sidecar and runtime
  `node_modules` (esbuild + sharp externalized), then builds the Tauri
  installer + Ed25519 update manifest (sign-update-manifest.mjs). The jar
  therefore boot per machine without loading any host Node.
- Tauri build: `tauri 2` + `tauri-build 2` (build-dep); the Rust `main.rs` is
  a tiny shell that resolves `runtime/node/node.exe` and spawns the sidecar
  verifying all files.

---

## 42. The build-decisions and why they exist (the design rationale)

1. **Zero UI framework.** The studio and compiled pages are hand-rendered
   template strings with inline standard-JS behavior (no
   React/Vue/Svelte). That is the ship guarantee: compiled pages depend on
   nothing, load instantly, and cannot rail/prehydrate into a framework
   mismatch. The studio proves this is viable — a full editor with tree,
   inspector, split code view, and drag-and-drop in plain DOM.
2. **tsc-monolith, not a module zoo.** Web-engine's single-file
   ~20k-line module keeps the bridge/studio/serving/server states in one
   place where the guarantee chain (parse → op → serialize → write-back)
   is consistent and tested.
3. **Optional native kernel behind a feature flag.** Rather than depend on
   windows-specific compilation on every install, the Rust crate always
   builds an ordinary CLI binary (the fallback), and the fast in-process
   `nova.node` is opt-in through `NOVA_LANGUAGE_KERNEL=1`. Correctness
   first (parity corpus), speed later (flattening planned).
4. **FFmpeg/sharp over in-house encoders.** Media returns to
   battle-tested external binaries; Nova owns the *policy* (rendition
   ladders, LQIP, content-addressing, restorable inputs) but not the
   pixel math.
5. **The file is the truth, everywhere.** Every surface (studio editor,
   canvas drag, VS Code, CLI, agents) ends at `printNovaComponent` →
   persist + conflicts handled through three-way merges, so there is no
   shadow model hierarchy to reconcile.
6. **Package scripts off by default.** One install must not execute
   what `nova add` installed — packages' capability surface is enforced
   before any code can even run once.

**Why this stack (one sentence each):** TypeScript + Node for iteration speed
and process/tool economy; Rust only where parsing hot-loops warranted a second
engine; Tauri (not Electron) because the app's job is to run the vendored node
in a window, not to be an app platform itself; sharp/FFmpeg because encoding
is a solved problem worth rowing upstream; esbuild because island users write
TS, and page delivery is per-route and needs speed; vitest/Playwright because
the guarantees are cross-layer property questions, not unit questions.


---

# PART VIII â€” SYSTEM REQUIREMENTS & THE RESOURCE MODEL

What hardware Nova needs, and exactly how it spends what it gets: CPU, RAM,
GPU, disk â€” with the measured numbers and the rules that keep them honest.
Single source of truth: `docs/PERFORMANCE_BUDGET.md` (architectural policy) and
`@nova/core`'s `PERFORMANCE_LIMITS` (the automated gates read from it â€” the
benchmark, the DevServer status endpoint and the Studio memory meter), so this
chapter cannot drift from the code without a build failure.

---

## 43.1 Hardware targets (three tiers)

| Tier | Specs | What it is good for |
| --- | --- | --- |
| **Minimum Target** | **4 GB RAM Â· 2 CPU cores Â· Integrated GPU** (Windows 10/11) | Code editor, diagnostics, single live preview, CSS animations, incremental rebuilds |
| **Comfortable Target** | **8 GB RAM Â· 4 CPU cores Â· Entry-level GPU** | Larger projects, complex previews, local image processing |
| **Advanced Workloads** | **16+ GB RAM Â· Multi-core CPU Â· Dedicated GPU** | Demanding video timelines, optional local AI inference models |

The baseline policy is explicit: Nova is designed to run responsively on
low-end hardware **without any cloud dependency** for local editing,
diagnostics and preview. Everything below exists to keep that promise.

---

## 43.2 CPU â€” where the cycles go

| Property | Budget | Condition |
| --- | --- | --- |
| **Idle CPU** | **< 1.0%** | after startup settles, no interaction |
| **Idle GPU** | **near 0%** | no active animations/transitions |
| **Frame rate** | 60 FPS | normal UI interaction, property tweaking, scrolling |
| **Keystrokeâ†’diagnostic latency** | **< 50 ms (p95)** | fast-path syntax/token check |

How it stays under budget:

1. **Sleep-when-idle (Rule 5):** no polling loops anywhere. File watching uses
   OS notifications (`ReadDirectoryChangesW` via the chokidar/dev watcher);
   every background parse/asset task carries a **CancellationToken** and exits
   cooperatively the moment a new keystroke invalidates it; animation loops
   switch off when the window loses focus.
2. **On-demand workers (Rule 1):** media pipelines and encoders are never
   started at boot. They spawn on first use, run one job at a time on small
   machines, and are evicted after an idle timeout â€” so the idle editor is
   always back near the core footprint.
3. **Concurrency by tier:** maximum **1 parallel worker** on dual-core/4 GB
   systems (2 on comfortable machines).

---

## 43.3 RAM â€” the split-budget model (scopes that must not be confused)

| Scope | Measured by | Budget | Kind |
| --- | --- | --- | --- |
| **Core runtime** (headless editor/compiler `DevServer`, child process, post-GC) | dedicated probe child | **< 100 MB RSS** â€” currently **~66 MB** (â‰ˆ34 MB headroom) | product budget Â· **CI gate** |
| **Full desktop process tree** (shell + workers + preview webview) | OS task manager | idle **250â€“350 MB**; with live preview **400â€“600 MB** | product target |
| **Pipeline worker** (parse/fragment caches; separate process on purpose) | probe reports `pipelineWorkerRssMB` | ~59 MB | reported separately so the 100 MB gate is never understated |
| **Benchmark harness driver** (fixtures/ASTs/metrics only) | benchmarks snapshot | < 250 MB | test-driver cap, **not** a product budget |
| **Image worker** | per-worker | â‰¤ 256 MB | lazy, evictable |
| **Video worker (FFmpeg)** | per-worker | â‰¤ 512 MB | one job at a time, never at boot |
| **AI inference worker** | per-worker | model-dependent, documented per model | opt-in, unloaded after idle |

Enforcement is mechanical: the gate
`node --expose-gc --max-old-space-size=128 benchmarks/run.js` **fails CI** if
the isolated core exceeds 100 MB or the harness driver exceeds 250 MB â€” and a
missing probe sample fails the gate too (it never passes on nothing). The
historical measurement bug it guards against: an earlier in-process sample
over-counted the core by ~25 MB because it shared memory with the test driver.

**Hard architectural rule:** if a capability can't fit the core budget it
**moves off-process or loads on demand** â€” the 100 MB number is never raised to
admit a feature. Caches are LRU-bounded (Rule 4: zero duplicate ASTs/texts/vDOMs),
and graceful degradation (Rule 6) drops non-essential caches and throttles
background tasks before touching source-file safety.

---

## 43.4 GPU â€” the deliberate absence

- **The desktop shell is a single webview** (Tauri/WebView2 on Windows â€” Rule
  2), not a bundled Chromium. Nova never launches redundant browser instances,
  so there is exactly one GPU process, owned by the OS webview.
- **The compiled runtime is GPU-conservative by design:** compositor-friendly
  animation properties only (`transform`, `opacity`, `filter`,
  `backdrop-filter`, colour) â€” layout-triggering keyframes are warned about
  (`PERF_EXPENSIVE_ANIMATION`, Â§25.5).
- **Zero-GPU throttle:** when a preview tab is backgrounded, animations and
  repaints are frozen entirely (`Zero-GPU Paused` state; the "Low-GPU
  Optimization Rules" + `prefers-reduced-motion` guards from Â§25), driving the
  idle-GPU target to near 0%.
- **The benchmark measures the headless Node process only** â€” no webview, no
  GPU process â€” so the CI memory gate can't be gamed by shifting work into a
  browser process.
- Graphical heavy lifting that *does* need real compute (video encodes, image
  ladders) is **CPU-side via FFmpeg/sharp**, not GPU â€” a deliberate choice for
  determinism on the 4 GB minimum machine. GPU is never required for any core
  feature; dedicated-GPU tier machines just make big timelines more comfortable.

---

## 43.5 Disk & platform footprint

| Item | Facts |
| --- | --- |
| **Platforms** | Windows first-class (10/11, WebView2); CI exercises the language/build layer headless per workflow; the addon today is verified on Windows |
| **Runtime floor** | Node **20+** (packaged: the vendored engine binary pinned and SHA-256-verified inside the app) |
| **Per-project disk** | every media output is content-addressed under `assets/` â€” rerunning a pipeline on identical bytes writes nothing; unused/duplicate assets are detected (`nova assets --unused/--duplicates`) |
| **Export sizes** | `nova.manifest.json` records every emitted file's size + SHA-256; `--split` keeps per-route fragments small and the runtime shareable across routes (`nova.<hash>.js`) |
| **App packaging** | the installer bundles the vendored Node + esbuild sidecar (sharp/esbuild kept external in `runtime/app/node_modules`); an unsigned-vs-signed distinction noted in Â§10 |
| **Boot** | no media/AI/encoder worker initialises at boot; the engine-jar boot gate (Â§17) is the only startup verification |

---

## 43.6 Monitoring â€” how a user sees these numbers

- **Studio memory meter** reads the same `PERFORMANCE_LIMITS` the CI gate uses;
  status surface: DevServer status endpoint emits the core RSS + pipeline
  worker RSS.
- **`nova doctor [--json]`** reports environment/toolchain health (Node floor,
  manifest validity, cache state) â€” the "is this machine adequate" command.
- **Gates:** the benchmark run is the knob â€” it fails on RSS breach in the
  *core* scope, computes language-slice timings (the Â§19 table), and keeps the
  CPU/GPU/table targets honest by construction of the probe child process.
