# Nova Threat Model

> **Status:** Living document. Covers the repository as it exists today and the boundaries
> that future work (preview, plugins, media, AI, cloud) must respect.
>
> **Sources:** `research docs/security.txt`, `research docs/nova_diagnostics_design.md`,
> `Complete_Architecture_for_Your_Own_Technology_Stack.pdf` (security layer), plus a direct
> review of `@nova/web-engine`, `@nova/project-model`, `@nova/language`, `@nova/diagnostics`
> and `@nova/cli`.
>
> **Rule of truth:** if this document and the code disagree, the code wins — then fix this document.

---

## 1. Purpose & scope

Nova is an installable, **local-first** developer platform. It opens project folders, parses a
declarative language, runs a local preview server, edits source files, and (later) will install
packages, load plugins, process media and optionally call remote AI services.

Each of those capabilities is a potential attack surface. This threat model:

- names the **assets** Nova must protect,
- defines what Nova **trusts** and **does not trust**,
- draws the **trust boundaries** between components,
- enumerates **attack scenarios** with impact and mitigations,
- and states which mitigations are **implemented today** vs. **required before a feature ships**.

It deliberately excludes: building the preview/plugin/cloud subsystems, and any claim that
passing a scanner means a system is "secure".

### Status legend

| Tag | Meaning |
|---|---|
| **IMPLEMENTED** | Enforced in code today; a regression test exists or is straightforward to add. |
| **PARTIAL** | Enforced in the current code path but incomplete (e.g. only one entry point validates). |
| **PLANNED** | A documented requirement for a feature that does not exist yet. |

---

## 2. Assets to protect

| # | Asset | Why it matters | Where it lives |
|---|---|---|---|
| A1 | **Project files & unsaved work** | Data loss or silent overwrite destroys user trust | Project folder on disk; in-memory `ProjectDocument` |
| A2 | **User secrets / API keys** | Leakage enables account and financial abuse | Env vars, future credential store, project config |
| A3 | **The host machine** | Untrusted project code must not reach OS/filesystem/privileged APIs | OS process, native shell |
| A4 | **Dependencies & extensions** | Malicious packages can compromise the toolchain | npm/pnpm graph, future plugin system |
| A5 | **AI/cloud account & data** | Source, media and keys sent off-device | Future provider adapters, cloud backend |
| A6 | **Diagnostics integrity** | Diagnostics are a versioned API other tools trust | `@nova/diagnostics` |
| A7 | **User reputation** | Generated sites shipping injected code affect the user | Exported HTML/CSS/JS |
| A8 | **Availability / responsiveness** | A hostile project must not freeze or OOM the editor | Main process, caches, workers |

---

## 3. Trust model

| Tier | Examples | Treatment |
|---|---|---|
| **Trusted** | Nova's own source, the in-repo CLI, the deterministic compiler | Trusted, but still bounds-checked |
| **Trusted-with-validation** | `nova.project.json`, `.nv` source authored by the user | Parsed defensively; never executed as host code |
| **Untrusted** | Any file inside an opened project folder; plugin code; media uploads; remote AI responses; HTTP requests to the dev server | Never trusted, ever — see §5 |
| **Out of scope (delegated)** | The user's browser, the OS, TLS of the OS credential store | Rely on platform capabilities rather than reinventing them |

> **The most critical rule:** *a project may contain malicious code, dangerous build scripts or
> dependencies. Nova must not assume a project is safe just because the user opened it.*

---

## 4. Trust boundaries

```
        ┌─────────────────────────────────────────────────────────────────┐
        │  OS / host machine (filesystem, env, credential store)            │
        └───────────────▲───────────────────────────────┬──────────────────┘
                        │  (B1) confined FS access        │ (B1) reads/writes
        ┌───────────────┴───────────────────────────────▼──────────────────┐
        │  Nova privileged core  (@nova/core, project-model, language,      │
        │  diagnostics, cli) — holds native capability                       │
        └───▲───────────────────▲───────────────────────────▲───────────────┘
            │ (B2) API          │ (B3) pipeline             │ (B4) future IPC
   ┌────────┴────────┐   ┌───────┴────────────┐   ┌─────────┴───────────┐
   │ Studio (UI)     │   │ ProjectPipeline /   │   │ Future: plugins,     │
   │ (browser)       │   │ WebCompiler         │   │ media workers, AI    │
   └────────▲────────┘   └────────┬────────────┘   └─────────┬───────────┘
            │ (B5) HTTP/SSE       │ (B6) renders              │ (B7) remote
            │                     ▼                           ▼
   ┌────────┴────────┐   ┌────────────────────┐   ┌──────────────────────┐
   │ Local dev server│   │ Untrusted project  │   │ Remote AI / cloud /  │
   │ 127.0.0.1 only  │   │ source (& preview) │   │ package registry      │
   └─────────────────┘   └────────────────────┘   └──────────────────────┘
```

| Boundary | Between | Current posture |
|---|---|---|
| **B1** | Nova core ↔ OS/filesystem | **IMPLEMENTED** — `assertPathInside` confines all project reads/writes; `atomicWriteFileSync`; `realpathSync` follows symlinks before the containment check |
| **B2** | Studio UI ↔ core HTTP API | **IMPLEMENTED** — API is served only on loopback; Host allow-list; Origin validated; CORS echoes the exact trusted origin, never `*` |
| **B3** | Pipeline ↔ untrusted source | **IMPLEMENTED (subset)** — parser/serializer never `eval`; single-file size ceiling; component expansion depth guard |
| **B4** | Core ↔ future plugins/media/AI workers | **PLANNED** — must not inherit privileged APIs (see §7) |
| **B5** | External network ↔ dev server | **IMPLEMENTED** — loopback bind by default; `allowExternal` required otherwise |
| **B6** | Compiler ↔ rendered preview | **IMPLEMENTED** — output sanitizers; preview is a separate document/frame; `postMessage` origin-checked |
| **B7** | Nova ↔ remote services | **PLANNED** — explicit data-sharing, redaction, reviewable edits |

---

## 5. Untrusted inputs

| Input | Entry point | Current handling |
|---|---|---|
| Project source (`.nv`) | `Tokenizer`/`Parser` | Parsed as data; never executed; size-capped (`MAX_SOURCE_FILE_BYTES` = 5 MB) |
| `nova.project.json` | `validateProjectManifest` | Typed + validated; entry path confined; unknown fields warn |
| HTTP request path/query | `DevServer` router | `decodeURIComponent` guarded; routes matched literally |
| HTTP request body | `readJsonBody` | 5 MB cap; JSON parsed in try/catch; abort-safe |
| `Host` / `Origin` headers | `DevServer` | Allow-listed (`permittedHosts`); untrusted → 403 |
| Node attributes / styles | `sanitizeAttributeName/Value`, `sanitizeCssPropertyName/Value` | Name grammar enforced; `on*` blocked; URL/`data:` schemes filtered |
| Theme tokens | `sanitizeThemeValue`, `sanitizeCssValue` | Strips `<>{};` and declaration breakouts |
| `postMessage` between Studio ↔ preview | reactive client script | `e.origin !== window.location.origin` → ignored |
| Diagnostic messages | `@nova/diagnostics` + CLI | Treated as text; JSON/SARIF escaped by `JSON.stringify` |
| Future: package manifests, plugin code, media files, AI responses | not present | PLANNED (see baseline) |

---

## 6. Attack scenarios

Impact scale: **Critical** (code execution / secret loss), **High** (data loss / cross-project
access), **Medium** (degradation / information exposure), **Low** (nuisance).

| ID | Scenario | Impact | Mitigation | Status |
|---|---|---|---|---|
| T-01 | Malicious project sets `entry: "../../../../etc/passwd"` or an absolute path | High | `assertPathInside(projectDir, entry)` rejects escapes; emits `PROJ_INVALID_CONFIG` | IMPLEMENTED |
| T-02 | Asset `src` pointing outside the project is copied during export | High | Export resolves each asset through `assertPathInside`; failures are diagnosed | IMPLEMENTED |
| T-03 | Symlinked file inside the project points to a secret outside it | High | `assertPathInside` resolves `realpathSync` of existing targets and their nearest existing ancestor before comparing | IMPLEMENTED |
| T-04 | A hostile website issues a cross-origin `fetch` to the loopback API and reads project files | High | Origin header validated on **all** routes; untrusted → 403; CORS echoes only the exact trusted origin | IMPLEMENTED |
| T-05 | DNS-rebinding: browser resolves attacker domain to `127.0.0.1`, sends `Host: evil.com` | High | `permittedHosts` allow-list rejects unknown Host headers with 403 | IMPLEMENTED |
| T-06 | Dev server accidentally bound to `0.0.0.0`, exposing the project to the LAN | High | `host` defaults to `127.0.0.1`; non-loopback requires explicit `allowExternal` | IMPLEMENTED |
| T-07 | Source containing `onclick="steal()"` is compiled into shipped HTML | High | Inline `on*` attribute names and values are dropped; `onClick` becomes a declarative `data-nova-action` handled by a scoped dispatcher; `style` strings are discarded | IMPLEMENTED |
| T-08 | `href="javascript:..."` / `vbscript:` / `file:` / `data:image/svg+xml` in an attribute | High | URL-bearing attributes are normalized (control chars/newlines stripped) and unknown schemes replaced with `#`; SVG data URIs blocked | IMPLEMENTED |
| T-09 | CSS breakout via `expression()` / `url(javascript:)` / `;}` in a style value | High | `sanitizeCssValue` neutralizes `javascript:`, `expression(` and dangerous `url(data|javascript|vbscript:)`, strips `;"'{}<>` | IMPLEMENTED |
| T-10 | Oversized source file or HTTP body exhausts memory | Medium | `MAX_SOURCE_FILE_BYTES` (5 MB) per file; `readJsonBody` aborts > 5 MB | IMPLEMENTED |
| T-11 | Deeply nested / recursive custom components cause a stack overflow | Medium | Component expansion depth guard emits a diagnostic instead of crashing | IMPLEMENTED |
| T-12 | Studio and preview are on different origins and a third party injects `postMessage` | Medium | Bridge ignores messages whose `origin` differs from `window.location.origin` | IMPLEMENTED |
| T-13 | Diagnostic message echoing untrusted source leaks a secret onto the console or into SARIF | Medium | Messages are data; never interpolated into HTML; CLI emits plain text; JSON/SARIF are escaped; CLI never prints absolute project paths in URIs | IMPLEMENTED |
| T-14 | Quick fix applies to a file edited since the diagnostic was produced, reverting newer work | High | `TextEdit` carries `expectedDocumentVersion` / `expectedTextHash`; the fix engine must verify before writing | PLANNED (`GAP-DIAG-02`) |
| T-15 | Quick fix has malformed / overlapping ranges, corrupting the buffer | High | Fix application must validate ranges and reject overlaps; atomic write + exact undo | PLANNED (`GAP-DIAG-02`) |
| T-16 | Interrupted write leaves a truncated project file | High | `atomicWriteFileSync` writes to a temp file then `renameSync`; a crash-safe journal that detects unfinished transactions is required | PARTIAL (`GAP-RT-03`) |
| T-17 | Malicious package install script runs on `nova add` | Critical | No auto-run of project scripts; explicit approval; lockfiles; scoped permissions | PLANNED (`GAP-EXT-01`) |
| T-18 | Plugin requests broad filesystem/network access | Critical | Capability-scoped permission model; deny by default; approval path | PLANNED (`GAP-EXT-01`) |
| T-19 | Media tool invoked with shell-concatenated user text (command injection) | Critical | Spawn FFmpeg via argument arrays; file-size/time/output limits; isolated worker | PLANNED (`GAP-MED-02`) |
| T-20 | AI-generated edit silently applied, or secrets sent with a prompt | High | Explicit data-sharing controls; redaction; validate-then-review-then-apply | PLANNED (`GAP-AI-01`) |
| T-21 | Dev server reachable by cloud-synced or LAN peer due to misconfiguration | Medium | Loopback default; documented isolation model before preview ships | PARTIAL (`GAP-SEC-04`) |

---

## 7. Security boundaries between components (rules)

1. **Preview never inherits privileged APIs.** The rendered site runs in its own document/context
   and communicates with Studio only through origin-checked `postMessage`. It must never receive
   direct filesystem, child-process or credential access.
2. **The dev server is loopback-only by default.** Non-loopback binding requires an explicit opt-in.
   Every request is Host- and Origin-validated before routing.
3. **The compiler is a pure function of data.** It never `eval`s source and never concatenates
   untrusted text into code; output is sanitized at attribute/style/URL boundaries.
4. **The project folder is the boundary.** Every read/write resolves and confines its target to the
   project root after following symlinks.
5. **Writes are atomic and reviewable.** No destructive action happens implicitly; a write that
   would clobber newer content must be detected and refused.
6. **Diagnostics are a versioned API.** Codes are stable; messages are untrusted data; the fix
   engine verifies revisions/hashes before applying.
7. **Future workers are isolated.** Plugins, media and AI jobs run with scoped permissions and
   cannot corrupt the project or reach privileged APIs.
8. **Security fails safe.** A failed check keeps the user's buffers and prior output intact rather
   than proceeding.

---

## 8. Implicit assumptions & non-goals

- **Assumption:** the OS and its TLS/credential primitives are trustworthy.
- **Assumption:** the user's own browser is not compromised.
- **Non-goal:** a bespoke native sandbox or heavyweight security framework. Prefer OS permissions
  and existing capabilities.
- **Non-goal:** continuous background vulnerability scanning inside the editor. Scanning belongs in
  development and CI.
- **Non-goal (this milestone):** implementing the preview, plugin, media, AI or cloud subsystems.

---

## 9. References

- NIST **Secure Software Development Framework (SSDF)** — `https://csrc.nist.gov/projects/ssdf`
- OWASP **Top 10** — `https://owasp.org/www-project-top-ten/`
- OWASP **Cheat Sheet Series** (path traversal, file upload, command injection) — `https://cheatsheetseries.owasp.org/`
- SARIF 2.1.0 (OASIS) — `https://docs.oasis-open.org/sarif/sarif/v2.1.0/os/sarif-v2.1.0-os.html`
- Related repo docs: `docs/security/security-baseline.md`, `docs/NOVA_SYNTAX_SPEC.md`,
  `research docs/nova_diagnostics_design.md`, `research docs/ROADMAP_STATUS.md`
