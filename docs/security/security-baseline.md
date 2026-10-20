# Nova Security Baseline

> **Status:** Living document. Normative requirements for the repository, tagged by how far each
> is enforced today.
>
> **Companion:** `docs/security/threat-model.md` (assets, boundaries, attack scenarios).
>
> The key words **MUST**, **MUST NOT**, **SHOULD**, **SHOULD NOT** and **MAY** are to be
> interpreted as described in RFC 2119.

### Requirement tags

| Tag | Meaning |
|---|---|
| **[IMPLEMENTED]** | Enforced in code today. Do not regress it. |
| **[PARTIAL]** | Enforced on at least one path but not yet everywhere. |
| **[PLANNED]** | Required before the named feature ships. |

---

## 1. Project files & path handling

| # | Requirement | Tag |
|---|---|---|
| FS-1 | Every filesystem read/write triggered by a project MUST resolve its target and confine it to the project root (`assertPathInside`). | **[IMPLEMENTED]** |
| FS-2 | Containment checks MUST be symlink-aware: resolve `realpath` of the target (or its nearest existing ancestor) before comparing against the project root. | **[IMPLEMENTED]** |
| FS-3 | Path validation failures MUST be reported as a diagnostic (`PROJ_INVALID_CONFIG` / `PROJ_ASSET_NOT_FOUND`) and MUST NOT crash the pipeline. | **[IMPLEMENTED]** |
| FS-4 | File writes MUST be atomic (write to a temp file, then rename; clean up the temp file on failure) so an interrupted write never truncates a project file. | **[IMPLEMENTED]** |
| FS-5 | A write that would overwrite content newer than the change was based on MUST be refused, not silently applied. | **[PLANNED]** (`GAP-DIAG-02`, `GAP-EDT-03`) |
| FS-6 | A crash-safe journal MUST detect an unfinished transaction on restart and offer recovery; a failed save MUST preserve the user's buffer. | **[PLANNED]** (`GAP-RT-03`) |
| FS-7 | Nova MUST NOT automatically delete files, rewrite configurations or overwrite newer work. | **[IMPLEMENTED]** |
| FS-8 | Single source files MUST be size-capped (currently 5 MB) with a diagnostic, not an OOM. | **[IMPLEMENTED]** |

**Code:** `assertPathInside`, `atomicWriteFileSync`, `MAX_SOURCE_FILE_BYTES` in
`packages/web-engine/src/index.ts`.

---

## 2. Permissions & the "never trust a project" rule

| # | Requirement | Tag |
|---|---|---|
| PERM-1 | Nova MUST NOT assume an opened project is safe. | **[IMPLEMENTED]** |
| PERM-2 | Nova MUST NOT automatically run untrusted install scripts or build commands when a project is opened. | **[IMPLEMENTED]** |
| PERM-3 | Privileged actions (running project scripts, granting a plugin filesystem access) MUST require explicit approval. | **[PLANNED]** (`GAP-EXT-01`) |
| PERM-4 | The previewed site MUST NOT inherit unrestricted access to Nova's filesystem APIs or native commands. | **[PARTIAL]** (`GAP-SEC-04` - the API is gated; process isolation lands with `GAP-PKG-01`) |
| PERM-5 | Future plugins MUST use least-privilege, capability-scoped permissions (deny by default). | **[PLANNED]** (`GAP-EXT-01`) |

---

## 3. Secrets

| # | Requirement | Tag |
|---|---|---|
| SEC-1 | API keys MUST NOT appear in source code, logs, diagnostic messages or version control. | **[IMPLEMENTED]** (policy) / **[PLANNED]** (credential store) |
| SEC-2 | Local secrets SHOULD use an OS credential store; cloud secrets SHOULD use a managed secrets service. | **[PLANNED]** |
| SEC-3 | Logs, diagnostics and crash reports MUST NOT include secrets, tokens, environment values or full sensitive source files. | **[PARTIAL]** |
| SEC-4 | The CLI MUST NOT print absolute filesystem paths in machine-readable output by default. | **[IMPLEMENTED]** |

**Code:** `packages/cli/src/index.ts` emits project-relative URIs only; JSON/SARIF are `JSON.stringify`-escaped.

---

## 4. Dependencies & supply chain

| # | Requirement | Tag |
|---|---|---|
| DEP-1 | Dependency auditing and vulnerability checks MUST run during development and CI — **not** continuously inside the editor. | **[IMPLEMENTED]** (`nova security`, CI) |
| DEP-2 | Dependency findings MUST be reviewed and dispositioned (accept / fix / block) with a documented reason; findings MUST NOT be blindly ignored or auto-approved. | **[IMPLEMENTED]** (`nova.toml` acceptance with a required reason) |
| DEP-3 | Secret scanning MUST run in CI; credentials MUST NOT be printed in CI logs. | **[IMPLEMENTED]** (`nova security`, CI; a finding carries a fingerprint, never the value) |
| DEP-4 | Lockfiles (pnpm) MUST be committed and updated deliberately. | **[IMPLEMENTED]** |
| DEP-5 | Nova MUST NOT add a heavyweight security framework, native sandbox or unnecessary runtime dependency before it is needed. | **[IMPLEMENTED]** |

---

## 5. Diagnostics & quick fixes

| # | Requirement | Tag |
|---|---|---|
| DIAG-1 | Diagnostic codes are a stable, versioned API; a code MUST NOT be reused for a different meaning. | **[IMPLEMENTED]** |
| DIAG-2 | Diagnostic messages are untrusted data. They MUST never be interpolated into HTML or executed. | **[IMPLEMENTED]** |
| DIAG-3 | Malformed ranges and offsets MUST be handled defensively (clamped, never crash the renderer). | **[IMPLEMENTED]** |
| DIAG-4 | A quick fix MUST verify document version / text hash before applying and REFUSE if the file changed. | **[PLANNED]** (`GAP-DIAG-02`) |
| DIAG-5 | Fix application MUST detect overlapping/malformed edits and reject them; multi-file or destructive fixes MUST be previewed. | **[PLANNED]** (`GAP-DIAG-02`) |
| DIAG-6 | Applying a fix MUST be atomic and exactly undoable. | **[PLANNED]** (`GAP-DIAG-02`) |
| DIAG-7 | Machine outputs MUST be escaped (JSON/SARIF) and MUST include a `schemaVersion`. | **[IMPLEMENTED]** |
| DIAG-8 | Ordinary configuration MUST NOT be able to suppress fatal integrity, write-failure or security/permission findings. | **[PLANNED]** (`GAP-DIAG-06`) |

---

## 6. Logging & recovery

| # | Requirement | Tag |
|---|---|---|
| LOG-1 | Security checks MUST fail safely without losing the user's changes. | **[IMPLEMENTED]** (atomic writes; last-good preview) |
| LOG-2 | Crash reporting MUST be opt-in, previewable, and exclude source content, environment values and full paths by default. | **[PLANNED]** |
| LOG-3 | Untrusted input rendered to a terminal MUST be emitted as plain text (no escape-sequence injection). | **[IMPLEMENTED]** |
| LOG-4 | Recovery MUST preserve the previous good state (last-known-good preview, prior build output). | **[PARTIAL]** |

**Code:** `lastGoodHtmlByRoute` in `DevServer`; export retains prior output on failure (`BUILD_OUTPUT_FAILED`).

---

## 7. Preview isolation & local server

| # | Requirement | Tag |
|---|---|---|
| PRV-1 | The dev server MUST bind to loopback (`127.0.0.1`/`localhost`/`::1`) by default. | **[IMPLEMENTED]** |
| PRV-2 | Non-loopback binding MUST require an explicit opt-in. | **[IMPLEMENTED]** |
| PRV-3 | Incoming `Host` headers MUST be validated against an allow-list (DNS-rebinding defense). | **[IMPLEMENTED]** |
| PRV-4 | `Origin` MUST be validated on all routes, including the API; CORS MUST echo only the exact trusted origin. | **[IMPLEMENTED]** |
| PRV-5 | The preview MUST be isolated from Nova's privileged interface (separate context, origin-checked messaging). | **[PARTIAL]** (`GAP-SEC-04` - the API is gated and the message bridge checks the sender; a separate context needs `GAP-PKG-01`) |
| PRV-6 | Request bodies MUST be size-capped and abort-safe. | **[IMPLEMENTED]** |
| PRV-7 | The preview security model (sandboxing, CSP, navigation restrictions) MUST be documented and enforced before live preview ships. | **[IMPLEMENTED]** (`docs/security/preview-isolation.md`) |

**Code:** `DevServer.start` (`allowExternal`, `permittedHosts`, Origin check, `API_CORS_HEADERS`), `readJsonBody`.

---

## 8. Plugins & packages (future)

| # | Requirement | Tag |
|---|---|---|
| PLG-1 | Plugins MUST declare required capabilities; access is denied by default. | **[PLANNED]** |
| PLG-2 | Granting a plugin privileged access (filesystem, network, process) MUST require explicit user approval and be revocable. | **[PLANNED]** |
| PLG-3 | Package resolution failures MUST be surfaced as `NOVA-EXT-8001`; permission denials as `NOVA-EXT-8002`. | **[PLANNED]** |
| PLG-4 | Plugin code MUST run isolated from the privileged core. | **[PLANNED]** |

---

## 9. AI data sharing (future)

| # | Requirement | Tag |
|---|---|---|
| AI-1 | Nova MUST tell the user when source or media will be sent to an external provider. | **[PLANNED]** |
| AI-2 | Users MUST be able to choose what is shared; secrets SHOULD be redacted where possible. | **[PLANNED]** |
| AI-3 | AI-generated edits MUST be validated and reviewed before applying, and MUST be reversible. | **[PLANNED]** |
| AI-4 | Core editing MUST remain usable with AI offline. | **[PLANNED]** |

---

## 10. Media processing (future)

| # | Requirement | Tag |
|---|---|---|
| MED-1 | Uploaded media MUST be treated as untrusted: validate file type, size and output limits. | **[PLANNED]** |
| MED-2 | External tools (e.g. FFmpeg) MUST be launched with argument arrays, never shell-concatenated strings. | **[PLANNED]** |
| MED-3 | Processing MUST run in an isolated worker with time and resource limits and MUST be cancellable. | **[PLANNED]** |

---

## 11. Cloud services (future)

| # | Requirement | Tag |
|---|---|---|
| CLD-1 | Authentication, authorization and encryption in transit MUST be defined before any cloud feature. | **[PLANNED]** |
| CLD-2 | Quotas and tenant isolation MUST be part of the initial cloud design. | **[PLANNED]** |

---

## 12. Releases & updates

| # | Requirement | Tag |
|---|---|---|
| REL-1 | Release artifacts SHOULD be signed. | **[PLANNED]** |
| REL-2 | Updates MUST be verified before installation. | **[PLANNED]** |
| REL-3 | Dependency tracking and a vulnerability-response path MUST be maintained. | **[PLANNED]** |

---

## 13. Security test plan

Security-relevant behavior is verified by automated tests plus review. Categories:

| Category | What is checked | Covered by |
|---|---|---|
| Malformed input | Truncated/oversized source, bad JSON, unterminated strings | `tests/baseline.test.ts`, `tests/diagnostics_cli.test.ts` |
| Path traversal | `../`, absolute escapes, symlink escape | `tests/security.test.ts` (this milestone) |
| Sanitizers | `on*`, `javascript:`/`vbscript:`/`file:`, `data:image/svg+xml`, CSS breakout, `expression()` | `tests/security.test.ts`, `tests/baseline.test.ts` |
| Unsafe rendering | Compiling malicious attributes yields no inline handlers | `tests/baseline.test.ts` |
| Range / offset edges | 0-offset, out-of-bounds, Unicode offsets | `tests/security.test.ts`, `tests/diagnostics_cli.test.ts` |
| No path leakage | Machine output uses relative URIs only | `tests/diagnostics_cli.test.ts` |
| Dev-server boundary | Host allow-list, Origin rejection, loopback bind | `tests/baseline.test.ts`, `tests/security.test.ts` |
| Dependency risks | Audit/secret scanning in CI | manual / CI (PLANNED) |
| Preview & plugin boundaries | Isolation and permission scoping | review before feature (PLANNED) |

**How to run:** `pnpm test` (all), `pnpm run typecheck`, `pnpm -r run build`,
`node --expose-gc --max-old-space-size=128 benchmarks/run.js`.

---

## 14. Implemented vs. required (summary)

**Implemented today**
- Project-bound, symlink-aware path confinement (`assertPathInside`).
- Atomic file writes (`atomicWriteFileSync`).
- 5 MB source-file and request-body ceilings.
- Loopback-only dev server; Host allow-list; Origin validation; origin-echoing CORS.
- HTML/CSS/URL/attribute sanitizers; `on*` and `style`-string rejection; SVG data-URI blocking.
- Origin-checked `postMessage` bridge; last-known-good preview.
- Stable diagnostic codes; escaped JSON/SARIF with `schemaVersion`; relative-only URIs in CLI output.

**Partial**
- Preview isolation beyond loopback (documented model pending).
- Crash-safe recovery journal.
- Secret redaction across all logs.

**Required next (not yet built)**
- Quick-fix engine with revision/hash verification, overlap rejection, atomic + undoable apply.
- Dependency/secret scanning in CI with a documented disposition process.
- Plugin permission scopes, media sandboxing, AI data-sharing controls, cloud auth — each defined
  *before* its feature is built.

---

## 15. What this baseline does NOT claim

Passing these checks does **not** mean Nova is secure. A clean scan is necessary, not sufficient.
Security is maintained by following these requirements at every boundary, reviewing new surfaces
(preview, plugins, media, AI, cloud) before they ship, and keeping this document current.

## 16. References

- `docs/security/threat-model.md` — assets, boundaries, attack scenarios.
- `research docs/security.txt` — the source requirements.
- NIST SSDF — `https://csrc.nist.gov/projects/ssdf`
- OWASP Top 10 — `https://owasp.org/www-project-top-ten/`
- OWASP Cheat Sheet Series — `https://cheatsheetseries.owasp.org/`
