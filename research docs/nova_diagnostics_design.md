# Nova Diagnostic and Error-Recovery System

**Status:** Proposed engineering specification  
**Audience:** Core/runtime, compiler, editor, CLI, SDK, plugin and QA teams  
**Scope:** Declarative-language diagnostics, source synchronization, project/config validation, builds, preview/runtime, packages/plugins, media and platform failures.

## 1. Goals and non-goals

Nova diagnostics should tell a user **what happened, where it happened, why it matters, and what safe next step is available**. They must remain useful to beginners while retaining stable, machine-readable interfaces for advanced users, editors, CI and extensions.

### Goals

1. One diagnostic model and code catalog shared by the language service, visual editor, source editor, CLI, build system and plugin API.
2. Precise locations in original editable files, including when errors originate in generated output or a visual operation.
3. Stable codes that automation can rely on across patch releases.
4. Incremental analysis that does not block typing or preview interactions.
5. Recoverable editing: malformed source or failed jobs should not destroy unsaved work or the last valid output.
6. Fixes that are previewable, revision-checked, atomic, undoable and tested.
7. Output formats for humans, Language Server Protocol (LSP), JSON and SARIF.
8. Privacy-conscious logs: no source code, tokens, environment variables or local file contents are uploaded by default.

### Non-goals for the first release

- Perfect error recovery for every possible malformed source file.
- Automatic rewriting of arbitrary JavaScript/TypeScript or unknown plugin code.
- Automatically applying potentially destructive or semantically ambiguous fixes.
- Hiding every underlying tool error. Nova should translate common failures into helpful guidance but retain technical details in an expandable, redacted details view.

## 2. User-facing contract

Every diagnostic shown to a user should answer four questions:

- **What:** a short, plain-language summary.
- **Where:** exact file and range, or the relevant component/job if no source range exists.
- **Why:** concise context and, when known, the cause.
- **Next:** a safe quick fix or concrete next step; otherwise a link to documentation or a command to collect diagnostics.

Example:

> **Unknown animation `fadeInn`** — `src/home.nova:8:16`  
> Nova does not know an animation named `fadeInn`. Did you mean `fadeIn`?  
> **Quick fix:** Replace `fadeInn` with `fadeIn`  
> **Learn more:** `nova://diagnostics/NOVA-LANG-2001`

Do not expose compiler stack traces as the primary message. Put technical details behind **Details**, and show a correlation ID for unexpected platform failures. Never claim an operation succeeded until it has been committed and verified.

## 3. System architecture

Use a pipeline with a single normalized diagnostic contract:

1. **Producers** emit structured findings: parser, type/semantic checker, project loader, source-sync engine, bundler, runtime/preview, media workers, package manager and plugins.
2. **Normalizer** maps tool-specific errors into Nova codes, severities, locations, remediation and redacted details.
3. **Enricher** adds related locations, source maps, component IDs, documentation links and candidate fixes.
4. **Reconciler** deduplicates findings, correlates them across revisions, rejects stale job results and clears diagnostics that no longer apply.
5. **Diagnostic store** keeps findings by project/document revision and publishes change events.
6. **Adapters** expose the findings to the editor, LSP, CLI, JSON/SARIF exporters and CI.

No producer should print its own bespoke message directly into the UI. Internal tool output is an input to the normalizer, not the public interface.

### Separation of concerns

- A **diagnostic** describes a condition.
- A **recovery state** describes what the system can safely continue doing.
- A **code action** proposes a change.
- A **job failure** describes a failed task and its retry/cancel options.
- A **fatal platform fault** describes an unexpected Nova defect or unrecoverable process-level issue.

An error does not automatically mean the editor must stop. Conversely, a warning can indicate a serious production risk. Severity and recoverability must be separate fields.

## 4. Diagnostic data model

Use a canonical TypeScript type in a small dependency-light package such as `@nova/diagnostics`. Internal source offsets should use a clearly documented representation; adapters convert to protocol-specific coordinates. LSP uses zero-based lines and UTF-16 code-unit columns, so conversion must happen at the adapter boundary. See the LSP range and diagnostic definitions in its specification: https://github.com/Microsoft/language-server-protocol/blob/gh-pages/_specifications/specification-3-14.md.

```ts
export type Severity = "error" | "warning" | "info" | "hint";
export type Impact = "blocking" | "degraded" | "advisory";
export type Recovery =
  | "continue" | "partial-result" | "last-good-preview"
  | "retryable" | "needs-user-action" | "blocked";
export type FixRisk = "safe" | "review" | "destructive";

export interface SourceLocation {
  uri: string;                 // normalized file URI, never a display-only path
  start: number;               // canonical offset; representation documented centrally
  end: number;                 // exclusive
  documentVersion?: number;    // editor buffer revision, when available
  componentId?: string;        // logical identity, when known
  generatedFrom?: SourceLocation[];
}

export interface RelatedLocation {
  location: SourceLocation;
  message: string;
}

export interface Diagnostic {
  id: string;                  // stable enough to track across nearby revisions
  code: string;                // public, stable rule ID
  severity: Severity;
  impact: Impact;
  recovery: Recovery;
  title: string;               // short, human-readable
  message: string;             // plain-language explanation
  primary?: SourceLocation;    // absent for global/job-level findings
  related?: RelatedLocation[];
  origin: string;              // e.g. nova-language, nova-sync, nova-build, publisher.plugin
  phase?: string;              // parse, validate, build, preview, media, install
  fingerprint: string;          // normalized correlation key, not a security hash
  fixes?: CodeAction[];
  help?: { summary?: string; uri?: string; docsVersion?: string };
  details?: { summary?: string; logId?: string; toolCode?: string };
  tags?: Array<"deprecated" | "unnecessary" | "security" | "performance">;
  projectRevision: number;
  documentVersion?: number;
}

export interface TextEdit {
  uri: string;
  start: number;
  end: number;
  newText: string;
  expectedDocumentVersion?: number;
  expectedTextHash?: string;
}

export interface CodeAction {
  id: string;
  title: string;
  kind: "quickfix" | "refactor" | "configure" | "retry" | "open-help";
  risk: FixRisk;
  preferred?: boolean;
  applicability: "exact" | "candidate" | "manual";
  edits?: TextEdit[];
  command?: { id: string; args?: unknown }; // allow-listed, capability checked
  previewSummary?: string;
}
```

### Data-model rules

- `code` is the stable automation key. Do not infer behavior from localized message text.
- `title` and `message` may be localized; code, origin, phase and structured data are not.
- `primary` may be absent for system-wide conditions (for example, a missing runtime dependency); still give the user a project, job or settings location.
- `fingerprint` should combine code, stable component identity or normalized path, and a short semantic anchor. Do not use line number alone, since lines shift.
- A diagnostic is valid only for the snapshot that produced it. Never show an old result as though it describes the current buffer; mark background results as “checking” or discard them.
- Limit untrusted plugin diagnostics to bounded message size, number of related locations, fix count and payload size.
- Keep raw stack traces out of the main object. Store a redacted log record referenced by `logId` when useful.

## 5. Stable code catalog

Use a stable prefix and reserved ranges. Built-in codes use `NOVA-<AREA>-<NUMBER>`; third-party rules use `NOVA-EXT.<publisher>.<rule>`. The exact initial assignments below are proposed and should be frozen in the catalog before public beta.

| Range | Area | Examples |
|---|---|---|
| `NOVA-LANG-1xxx` | Syntax and parsing | unexpected token, missing delimiter, malformed block |
| `NOVA-LANG-2xxx` | Types, names and semantics | unknown animation, unknown property, invalid event handler |
| `NOVA-PROJ-3xxx` | Project, config and assets | invalid project format, missing referenced asset |
| `NOVA-SYNC-4xxx` | Visual/source synchronization | source conflict, unsupported syntax, missing component identity |
| `NOVA-BUILD-5xxx` | Build and output | dependency failure, bundling error, output write failure |
| `NOVA-RUN-6xxx` | Preview and runtime | component exception, failed route load, network resource failure |
| `NOVA-MEDIA-7xxx` | Media processing | unsupported codec, invalid image, cancelled transcode |
| `NOVA-EXT-8xxx` | Packages, plugins and permissions | package resolution, incompatible API, permission denied |
| `NOVA-PERF-9xxx` | Performance and quality | oversized asset, expensive animation, large bundle |
| `NOVA-SYS-99xx` | Nova internal/platform failures | worker crash, recovery journal failure, unexpected exception |

### Initial public catalog proposal

| Code | Default severity | Meaning / recommended response |
|---|---|---|
| `NOVA-LANG-1001` | Error | Unexpected token; point to the smallest suspicious token and show expected forms if known. |
| `NOVA-LANG-1002` | Error | Missing closing delimiter; offer insertion only when the parse context gives one unambiguous delimiter. |
| `NOVA-LANG-1003` | Error | Unterminated string; offer a closing quote only when the intended value is unambiguous. |
| `NOVA-LANG-1004` | Error | Malformed block; recover at a safe synchronization token and preserve the original text. |
| `NOVA-LANG-2001` | Error | Unknown name/animation; suggest closest valid names and safe replacement candidates. |
| `NOVA-LANG-2002` | Error | Invalid property value; include expected type, accepted values and the source location of the property. |
| `NOVA-LANG-2003` | Error | Invalid component nesting; identify the parent and child locations. |
| `NOVA-LANG-2004` | Warning | Deprecated language feature; explain replacement and provide a migration fix when semantics are clear. |
| `NOVA-PROJ-3001` | Error | Unsupported or malformed project format; suggest backup/restore or a supported migration, not hand edits. |
| `NOVA-PROJ-3002` | Error | Referenced asset not found; offer path correction or asset picker. |
| `NOVA-PROJ-3003` | Error | Duplicate or invalid component identity; regenerate only after previewing consequences. |
| `NOVA-PROJ-3004` | Warning | Optional configuration invalid; show the default behavior Nova will use. |
| `NOVA-PROJ-3005` | Warning | A diagnostic suppression has passed its expiry date, so the finding it silenced is reported again. |
| `NOVA-PROJ-3006` | Warning | A data source has no entry in the API contract, so its response is not checked; regenerate the contract or add the endpoint. |
| `NOVA-SYNC-4001` | Warning/Error by operation | Visual editor cannot fully represent this source construct; preserve source and enter partial/code-only mode. |
| `NOVA-SYNC-4002` | Error | Source changed externally since the edit was prepared; recompute or merge rather than overwriting. |
| `NOVA-SYNC-4003` | Error | Visual and source edits conflict; show a three-way comparison and block destructive writes. |
| `NOVA-SYNC-4004` | Error | Source mapping is unavailable; disable unsafe visual write-back and keep source editing available. |
| `NOVA-BUILD-5001` | Error | Build tool reports a source error; map to original source and include the underlying tool code in Details. |
| `NOVA-BUILD-5002` | Error | Dependency cannot be resolved; show which import requested it and the safe install/config options. |
| `NOVA-BUILD-5003` | Error | Production output could not be committed; retain the prior output and show filesystem/retry instructions. |
| `NOVA-RUN-6001` | Error | Preview runtime exception; map to source/component and allow other independent parts of the editor to remain usable. |
| `NOVA-RUN-6002` | Warning | Resource failed to load; show URL/path and status without exposing credentials or query secrets. |
| `NOVA-RUN-6003` | Error | A response does not have the shape the API contract declares; name the field and update the backend or regenerate the contract. |
| `NOVA-RUN-6004` | Info | The browser is offline, so a write was queued instead of being sent; it is sent when the connection returns. |
| `NOVA-MEDIA-7001` | Error | Input media is invalid or unsupported; identify supported formats and recommend conversion only if safe. |
| `NOVA-MEDIA-7002` | Info | Media job cancelled; cancellation is not shown as a failure. |
| `NOVA-EXT-8001` | Error | Package resolution failed; show package, requested range, and dependency path. |
| `NOVA-EXT-8002` | Error | Plugin action denied by capability policy; name the requested capability and approval path. |
| `NOVA-EXT-8003` | Warning | Plugin API version incompatible; show required and available versions. |
| `NOVA-PERF-9001` | Warning | Asset or bundle exceeds configured budget; show measured size and the configured threshold. |
| `NOVA-PERF-9002` | Warning | Animation likely triggers expensive layout/paint work; suggest profiling and safer patterns, not a guaranteed fix. |
| `NOVA-SYS-9901` | Error | Background worker crashed; restart the worker, preserve buffers and attach a redacted log ID. |
| `NOVA-SYS-9902` | Error | Recovery journal could not be committed; stop risky write-back, keep unsaved content if possible, and prompt to export a recovery copy. |
| `NOVA-SYS-9999` | Error | Unexpected Nova failure; show a friendly message, correlation ID, and redacted diagnostic-report action. |

Catalog rules:

- Never reuse a retired code for a different meaning.
- Changes that narrow or materially change a code's meaning require a new code or a documented migration.
- Adding codes is backward-compatible; removing a code requires a deprecation period.
- A code page must document severity, trigger, examples, recovery behavior, available fixes, configuration and version introduced.
- Plugin codes must be namespaced and must not impersonate built-in areas.

## 6. Source locations and mappings

### Canonical location strategy

1. Use one central `SourceText` abstraction for Unicode, line-ending normalization, offsets and line maps.
2. Internally use one offset convention and make it explicit in the API. Prefer byte offsets into the exact UTF-8 snapshot for compiler/storage efficiency; LSP adapter converts to UTF-16 line/character positions, tested with non-BMP Unicode and CRLF files. If the editor's text engine natively uses UTF-16, using UTF-16 offsets throughout is also acceptable, provided all components share the same convention.
3. Use half-open ranges `[start, end)` consistently.
4. Location URI is normalized and rooted in the project. Do not leak absolute home-directory paths in shared reports by default.
5. A source map can carry multiple origins when generated code comes from a component plus a style or template declaration.
6. For visual-only operations, location may be a `componentId` and a property path such as `style.background`; selecting the diagnostic should focus that property in the inspector.
7. When no precise token is known, anchor to the smallest containing expression/block and label the location as approximate internally, so the UI does not falsely imply character-level certainty.

### Mapping chain

`user source -> parsed node -> semantic node/component ID -> generated output/source map -> build/runtime diagnostic`

Carry node IDs and origin spans through transforms. Never reconstruct original source positions from generated line numbers alone. If mapping is missing, report the generated path under Details, warn the user that source mapping is unavailable, and avoid a risky automatic edit.

### Revision and stale-result rules

Every editor buffer has a monotonically increasing document version; every committed project operation has a project revision. Every asynchronous check/build/preview job records the exact versions it read. When a result arrives, publish it only if it still matches, or present it as an explicitly stale background result. A quick fix must verify expected versions/text hashes again immediately before applying edits. If the document changed, reject the action and recompute instead of applying a stale patch.

## 7. Suggestions and quick fixes

Quick fixes are part of the diagnostic contract but must be conservative.

### Risk classes

- **Safe:** deterministic local edit with no meaningful interpretation choice, such as correcting a unique typo or inserting an unambiguous missing delimiter. Can be applied directly if the user invokes it; automatic application is off by default.
- **Review:** plausible fix where semantics or project-wide effects need review, such as updating an import, migrating an API, changing an asset reference or modifying several files. Always preview the diff.
- **Destructive:** may discard/overwrite data, change project architecture, delete files or alter major semantics. Never auto-apply; require explicit confirmation and a recoverable backup.

“Safe” does not mean “silently run.” The user must invoke a fix or separately enable an explicit automation policy.

### Fix execution protocol

1. Validate the fix's schema and permissions.
2. Verify document/project versions and expected text hashes.
3. Check edit ranges for invalid or overlapping edits; sort edits in descending offset order per file.
4. Display a human-readable diff for review/destructive fixes and any multi-file change.
5. Write changes through a transaction/journal: stage temporary files, flush as supported, commit atomically where the filesystem permits, and retain a rollback record.
6. Reparse/revalidate affected files and dependencies.
7. If verification fails, offer **Undo fix** and restore the exact prior content. Do not claim the problem is fixed until validation is complete.
8. Record fix ID, originating diagnostic, modified file set and result in local history; do not collect source text as telemetry.

For a multi-file fix, validate every edit before any mutation. If atomic rename is not available across all files, use a recoverable journal and mark the transaction as interrupted if the app crashes mid-commit. Never silently leave a half-applied workspace change.

### Fix types

- Token replacement / typo correction.
- Insert missing token or delimiter.
- Add/import an existing package or symbol.
- Change a value to an allowed enum/type.
- Open a visual property or asset picker.
- Migrate from a deprecated language or package API.
- Retry, cancel or restart a failed background job.
- Open documentation or copy a redacted troubleshooting command.

Fixes should use structured edits/commands rather than arbitrary shell snippets. Plugin-supplied commands run only through a capability-checked, allow-listed API.

## 8. Suggestions engine

Use deterministic rules first; do not require an AI model to explain normal syntax errors.

1. Generate candidates from local grammar/semantic context.
2. Rank by exact type compatibility, edit distance, scope and frequency in the current project.
3. Filter candidates that are inaccessible, deprecated or would introduce a cycle/security problem.
4. Only label a fix **preferred** when there is one clearly better candidate.
5. If several candidates are plausible, show choices and explain them rather than guessing.
6. AI may optionally propose a patch for complex errors, but it must be labeled as generated, shown as a diff, validated, and confirmed. It must never bypass the deterministic safety pipeline.

For unfamiliar error codes, provide `nova explain NOVA-LANG-2001` or an in-editor documentation link that opens the same code reference.

## 9. Recovery behavior by subsystem

### Parser / language service

- Parse incrementally where practical.
- On malformed source, construct error/missing-token nodes and continue at safe synchronization points such as a closing brace, component boundary or declaration boundary.
- Keep valid sibling nodes available for outline, diagnostics and preview.
- Avoid cascades: cap follow-on diagnostics when one syntax error makes downstream interpretation unreliable, and mark suppressed checks as deferred rather than pretending they passed.
- If the input is unrecoverable, preserve the buffer, return the diagnostics found so far and keep editing features that do not depend on the invalid tree.
- Babel documents `errorRecovery` as a useful pattern but also notes that some errors remain unrecoverable; Nova must therefore define its own recovery guarantees and fallbacks rather than promise perfect recovery. https://babel.dev/docs/babel-parser

### Live preview

- If the newest project revision compiles, show it.
- If it fails, keep the **last known-good preview** visible with an explicit stale banner and identify the source revision it represents.
- Never imply that stale output is the current code. Provide actions to return to the last good revision, inspect errors or retry.
- Isolate preview runtime faults so an exception in one component does not crash the editor shell. Restart only the affected preview boundary where feasible.

### Visual/source synchronization

- Unsupported syntax must be preserved byte-for-byte where feasible; show a partial-visual-mode diagnostic and mark uneditable regions.
- If an external tool edits a file while Nova has a pending change, compute a three-way comparison (base, editor buffer, disk). Do not choose a winner silently.
- Source mapping uncertainty disables visual write-back for the affected span but should not disable ordinary source editing.
- Every visual mutation is an operation with inverse data, revision preconditions and stable component identity.

### File I/O and persistence

- Write to a temporary sibling file and rename atomically where supported.
- Maintain a bounded recovery journal and periodic checkpoints; coalesce high-frequency edits rather than fsyncing each keystroke.
- If save fails, keep the unsaved buffer and clearly show **Not saved**. Offer retry, Save As/export recovery copy, or open the containing folder. Never drop edits.
- On restart, detect an unfinished transaction and offer restore or inspect. Do not execute untrusted project code to recover a document.

### Project format migration

- Validate format version before mutating files.
- Migration is a versioned transform with preconditions, backup/recovery copy and post-migration validation.
- If migration fails, preserve the original and stop. Do not leave a half-migrated project.
- Report the source version, target version, failed migration step and restore option.

### Builds and deployment artifacts

- Build into a staging output directory; replace the current successful output only after the build and integrity checks pass.
- Failed builds never erase the last successful output.
- Distinguish source error, dependency/network failure, out-of-disk-space, permission error and Nova bug.
- Support cancellation and terminate child tasks; canceled jobs are not errors.

### Media jobs

- Validate input metadata before allocating large memory buffers.
- Run CPU/GPU-heavy tasks away from the editor's interaction path; support cancellation and bounded concurrency.
- Detect unsupported codecs, insufficient disk space, device loss and out-of-memory conditions distinctly.
- Write media outputs to staging locations and commit only when complete; preserve originals by default.

### Packages and plugins

- Resolve dependencies deterministically and report the path from the root package to the failing dependency.
- Verify package identity/integrity where supported; do not execute install scripts or plugins without the expected permission model.
- Run untrusted plugin analysis/processing with bounded time, memory and permissions. On crash or timeout, disable/restart the plugin worker and preserve the project.
- Treat plugin diagnostics as untrusted: sanitize markup, links and payloads; do not render HTML from a diagnostic message.

### Unexpected Nova failure

- Catch errors at subsystem boundaries, attach an internal correlation ID, redact sensitive fields and record a bounded local log.
- Preserve user buffers and journal state before restarting a worker where possible.
- Do not swallow programming defects as user-facing warnings. Show a clear failure, mark the affected capability unavailable and provide a report action.
- Crash reporting is opt-in, previews the report, and excludes source content, environment values, tokens and full filesystem paths by default.

## 10. Editor, CLI, API and CI presentation

### Editor experience

- Underline exact spans in source; use separate colors/icons for errors, warnings, info and hints, with text labels for accessibility.
- Diagnostic panel supports grouping by file, phase, severity, source and stale/current status.
- Selecting a diagnostic jumps to source or the relevant visual property.
- Show one primary message and collapse repetitive downstream errors under a “related problems” group.
- Use inline fixes and a command palette; show previews for multi-file or review/destructive fixes.
- Provide “Copy diagnostic” as a safe redacted text block.

### CLI contract

Recommended commands:

```bash
nova check                  # validate without writing files
nova check --watch           # incremental checks
nova build                  # production build; preserve prior output on failure
nova doctor                 # inspect environment, permissions, cache and toolchain
nova explain NOVA-LANG-2001 # explanation and remediation for a code
nova diagnostics --format=json
nova diagnostics --format=sarif --out nova.sarif
```

Use human-readable colored output on an interactive terminal; plain output when piped. `--format=json` and `--format=sarif` must be stable, versioned machine interfaces. Support `--quiet`, `--verbose`, `--max-warnings` and a CI strict mode. CI exit policy: `0` success, `1` project diagnostics violating the selected policy, `2` Nova invocation/configuration error, `3` internal platform failure. Document this distinction and never depend on parsing English output for exit status.

### LSP

Implement standard diagnostic publication, related information, code actions and version-aware edits. The LSP spec says a newly published diagnostic set replaces the previous set for that document, so send an empty set when a document's findings are cleared. Convert canonical ranges into the LSP coordinate scheme at the boundary. Expose Nova-specific metadata in protocol `data` only behind a documented versioned schema, and keep standard fields useful in generic editors. Reference: https://github.com/Microsoft/language-server-protocol/blob/gh-pages/_specifications/specification-3-14.md.

### JSON and SARIF

- JSON is for tooling integration and should include a top-level `schemaVersion`.
- SARIF is for static-analysis/CI interchange; map stable Nova rule IDs, severity, locations, related locations and available fixes where they fit the standard. SARIF 2.1.0 is an OASIS standard intended for static-analysis results: https://docs.oasis-open.org/sarif/sarif/v2.1.0/os/sarif-v2.1.0-os.html.
- Never promise lossless interchange if a Nova-specific recovery state, visual property path or transaction state has no direct SARIF equivalent; include documented properties where supported.

## 11. Configuration and suppressions

Keep defaults sensible and require no configuration for ordinary projects. Optional configuration can live in `nova.toml`:

```toml
[diagnostics]
format = "human"
fail_on = "error"
max_warnings = 0

[diagnostics.rules]
# Example only; do not suppress security or project-integrity checks this way.
"NOVA-PERF-9001" = "warning"
```

Policy should support default severity overrides only for eligible rule classes. Do not allow ordinary config to hide fatal project-integrity errors, failed writes or security/permission enforcement. Support narrow, documented suppressions with a reason, exact code and limited scope. If suppressions can expire, display expired suppressions as diagnostics. Avoid a blanket ignore-all switch in production CI.

## 12. Security, privacy and reliability

- Normalize URIs and reject path traversal in locations and edits.
- Verify file version/hash immediately before applying fixes.
- Restrict commands to allow-listed, capability-checked actions; a diagnostic may not directly cause arbitrary shell execution.
- Sanitize terminal escape sequences, HTML, markdown links and plugin messages.
- Redact secrets, signed URLs, authorization headers, environment values and sensitive query parameters from logs.
- Bound CPU, memory, output bytes, recursion depth and number of diagnostics from plugins and malformed projects.
- Do not upload source or diagnostic content by default. If opt-in crash reporting exists, preview exactly what will be sent.
- Keep diagnostic history local and bounded; let users clear it.
- Use append-only event/audit records for destructive recovery actions, but avoid logging document contents.

## 13. Testing requirements

### Unit tests

- Every rule: code, default severity, title, remediation, docs reference and recovery behavior.
- Range math for ASCII, emoji/non-BMP characters, combining marks, tabs, LF/CRLF/CR, empty files and end-of-file positions.
- Stable fingerprints under whitespace/line movement and appropriate changes when the underlying issue changes.
- Fix schema validation, overlap detection, stale version rejection, permission checks and rollback.
- Source-map chains through language transforms, generated modules and bundled output.

### Golden tests

Store sample files with expected diagnostics in a stable text format such as:

```text
# test: unknown-animation
# expect: NOVA-LANG-2001 error at 8:16-8:22
```

Golden tests must assert code, severity, range, related locations, fix title and resulting file—not only the English message. Keep separate snapshots for localized presentation strings.

### Property-based and fuzz tests

- Feed random/malformed input, truncation at every token boundary, nested braces, duplicate IDs, invalid Unicode sequences where applicable, huge strings and deeply nested syntax to the parser and project loader.
- Invariants: no crash, no infinite loop, bounded memory growth, deterministic output for identical inputs, and no source mutation during checking.
- Fuzz recovery journals, migrations, path normalization and plugin diagnostic payloads.

### Integration tests

- A syntax error appears in the editor, CLI and JSON output with the same code and compatible locations.
- A diagnostic clears when fixed; stale results from older revisions are not re-published.
- Apply a quick fix, verify it, undo it and assert byte-for-byte restoration.
- External file changes trigger conflict UI instead of overwrite.
- Failed build retains the previous successful output.
- A simulated crash during a multi-file edit is recoverable on next launch.
- Unsupported source remains intact after visual edits elsewhere in the file.
- Plugin crash/time-out does not crash the editor or corrupt the project.

### End-to-end and usability tests

- Test first-run tutorial and `create -> dev -> edit -> build` on a clean machine.
- Have novice users resolve representative syntax, asset, dependency and sync errors without staff explanation.
- Measure whether the user understood the error and completed the repair, not just whether they clicked a fix.
- Include keyboard-only and screen-reader checks; severity should not be communicated by color alone.

### Performance and resilience tests

Suggested initial release gates on a named reference machine; revise only through explicit performance review:

| Metric | Initial gate |
|---|---:|
| Common single-file diagnostics after edit | p95 under 100 ms for a 1,000-line fixture |
| Typing remains responsive while project checks run | No synchronous project-wide analysis on the UI thread |
| Quick-fix application overhead (excluding re-analysis) | p95 under 50 ms for one-file fixes |
| Diagnostic result correctness for unchanged snapshot | Deterministic across repeated runs |
| Stale quick fixes | 100% rejected |
| Unintended mutations from `nova check` | 0 |
| Failed builds overwriting prior successful output | 0 |
| Quick-fix test coverage | Every built-in fix has an apply/validate/undo test |
| Unexpected exceptions shown to users | Friendly message + correlation ID; raw stack trace not in primary UI |

Run benchmarks against small, medium and large projects, including thousands of nodes and many files. Record p50/p95, CPU time, peak RSS, cancellation delay and memory after long editing sessions. Avoid a single average number: tail latency and leak behavior are important.

## 14. Diagnostics development workflow

Every new rule or changed rule must include:

1. A unique code and a code-reference page.
2. Trigger examples and non-trigger examples.
3. Primary and related-location rules.
4. Severity, impact and recovery policy.
5. Proposed remediation and fix risk classification.
6. Golden tests and, for a fix, apply/verify/undo tests.
7. CLI, editor, JSON and SARIF adapter checks as relevant.
8. A performance bound or rationale that it runs only in background.
9. Privacy review if details/logs may contain project or environment data.

Catalog changes should be reviewed by a designated diagnostics maintainer. Treat the schema, code IDs and machine-readable CLI formats as public APIs with compatibility rules.

## 15. Delivery roadmap

### Phase 1 — Contract and catalog

Create the canonical types, code registry, severity/recovery definitions, URI/range utilities, documentation generator and test fixtures. Establish naming and compatibility policy before the first public release.

**Exit gate:** every diagnostic emitted by the prototype passes schema validation; no subsystem prints user-facing ad hoc errors.

### Phase 2 — Language and CLI foundation

Implement parser/semantic diagnostics, source maps, `nova check`, `nova explain`, human output and JSON output. Add malformed-source recovery and golden tests.

**Exit gate:** common syntax/name errors are precise, stable, actionable and never destroy a user buffer.

### Phase 3 — Editor and LSP

Add live diagnostics, related locations, code actions, version-aware edits, stale-result rejection and visual property navigation.

**Exit gate:** all fixes are validated, revision-guarded, and undoable; common diagnostics do not block typing.

### Phase 4 — Transactional recovery

Implement save journals, atomic output promotion, source conflict UI, migration backups, last-good preview and worker restart behavior.

**Exit gate:** injected crashes and failed writes recover without loss or silent overwrite.

### Phase 5 — Build, packages, plugins and media

Normalize third-party failures, add job cancellation/retry, package-resolution traces, plugin limits, redaction, and SARIF export.

**Exit gate:** external failures are categorized consistently and isolated jobs cannot corrupt the project or freeze the editor.

### Phase 6 — Hardening and release

Complete fuzzing, accessibility, novice usability studies, performance benchmarks, documentation audit and public compatibility review.

**Exit gate:** release gates in Section 13 pass on supported operating systems and reference hardware.

## 16. Definition of done

Nova's diagnostic system is ready for a stable release when users can reliably answer “what broke, where, why, and what can I safely do next?”; all subsystems share stable codes and revision-aware locations; quick fixes cannot silently overwrite newer edits; malformed source keeps the editor usable; failed saves/builds preserve recoverable work; CLI/LSP/JSON/SARIF outputs are tested; and performance, privacy and crash-recovery gates pass on documented reference systems.

**Design principle:** diagnostics are not error strings—they are versioned, testable product APIs. Recovery is not “keep going at all costs”; it is continuing only where Nova can preserve correctness and user work.
