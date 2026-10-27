# Nova — The Complete Guide

> Everything about the Nova platform: what it is, how the repository is organised, what
> every package does, the whole `.nv` language, every CLI command, and worked code
> examples. Canonical, deep detail lives in `docs/NOVA_SYNTAX_SPEC.md`,
> `docs/PERFORMANCE_BUDGET.md` and the crate README
> (`packages/language-kernel-rs/README.md`); this guide is the map.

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
```
