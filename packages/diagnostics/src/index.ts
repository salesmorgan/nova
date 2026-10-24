/**
 * Nova Diagnostic and Error-Recovery Data Model
 * Direct implementation of nova_diagnostics_design.md specifications.
 */

export type Severity = "error" | "warning" | "info" | "hint";
export type Impact = "blocking" | "degraded" | "advisory";
export type Recovery =
  | "continue"
  | "partial-result"
  | "last-good-preview"
  | "retryable"
  | "needs-user-action"
  | "blocked";

export type FixRisk = "safe" | "review" | "destructive";

export interface SourceLocation {
  uri: string;
  start: number;
  end: number;
  documentVersion?: number;
  componentId?: string;
  generatedFrom?: SourceLocation[];
}

export interface RelatedLocation {
  location: SourceLocation;
  message: string;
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
  command?: { id: string; args?: unknown };
  previewSummary?: string;
}

export interface Position {
  line: number;
  character: number;
}

export interface Range {
  start: Position;
  end: Position;
}

export interface Diagnostic {
  id: string;
  code: string;
  severity: Severity;
  impact: Impact;
  recovery: Recovery;
  title: string;
  message: string;
  range?: Range;
  primary?: SourceLocation;
  related?: RelatedLocation[];
  origin: string;
  phase?: string;
  fingerprint: string;
  fixes?: CodeAction[];
  help?: { summary?: string; uri?: string; docsVersion?: string };
  details?: { summary?: string; logId?: string; toolCode?: string };
  tags?: Array<"deprecated" | "unnecessary" | "security" | "performance">;
  projectRevision: number;
  documentVersion?: number;
}

export interface NovaDiagnostic {
  code: string;
  severity: Severity | string;
  message: string;
  range?: Range;
  uri?: string;
  file?: string;
  source?: string;
  primary?: SourceLocation;
  related?: RelatedLocation[];
  relatedInformation?: unknown[];
  id?: string;
  impact?: Impact;
  recovery?: Recovery;
  title?: string;
  origin?: string;
  phase?: string;
  fingerprint?: string;
  fixes?: CodeAction[];
  help?: { summary?: string; uri?: string; docsVersion?: string };
  details?: { summary?: string; logId?: string; toolCode?: string };
  tags?: Array<"deprecated" | "unnecessary" | "security" | "performance">;
  projectRevision?: number;
  documentVersion?: number;
  [key: string]: unknown;
}

export const DiagnosticCodes = {
  // Syntax & Parsing (1xxx)
  LANG_UNEXPECTED_TOKEN: "NOVA-LANG-1001",
  LANG_MISSING_DELIMITER: "NOVA-LANG-1002",
  LANG_UNTERMINATED_STRING: "NOVA-LANG-1003",
  LANG_MALFORMED_BLOCK: "NOVA-LANG-1004",

  // Types, Names & Semantics (2xxx)
  LANG_UNKNOWN_NAME: "NOVA-LANG-2001",
  LANG_INVALID_PROPERTY_VALUE: "NOVA-LANG-2002",
  LANG_INVALID_NESTING: "NOVA-LANG-2003",
  LANG_DEPRECATED_FEATURE: "NOVA-LANG-2004",
  LANG_INVALID_ARIA_VALUE: "NOVA-LANG-2005",
  LANG_MISSING_ACCESSIBLE_NAME: "NOVA-LANG-2006",
  LANG_A11Y_ISSUE: "NOVA-LANG-2007",
  LANG_TREE_DEPTH_EXCEEDED: "NOVA-LANG-2009",
  LANG_DUPLICATE_ATTRIBUTE: "NOVA-LANG-2010",
  LANG_UNKNOWN_ELEMENT: "NOVA-LANG-2011",

  // Motion & animation (1xxx)
  MOT_INVALID_KEYFRAME: "NOVA-MOT-1001",
  MOT_UNKNOWN_ANIMATION: "NOVA-MOT-1002",
  MOT_INVALID_TRIGGER: "NOVA-MOT-1003",
  MOT_DUPLICATE_ANIMATION: "NOVA-MOT-1004",

  // Project & Assets (3xxx)
  PROJ_MALFORMED_FORMAT: "NOVA-PROJ-3001",
  PROJ_ASSET_NOT_FOUND: "NOVA-PROJ-3002",
  PROJ_DUPLICATE_IDENTITY: "NOVA-PROJ-3003",
  PROJ_INVALID_CONFIG: "NOVA-PROJ-3004",
  PROJ_EXPIRED_SUPPRESSION: "NOVA-PROJ-3005",
  PROJ_UNCOVERED_DATA_SOURCE: "NOVA-PROJ-3006",

  // Synchronization (4xxx)
  SYNC_UNSUPPORTED_SYNTAX: "NOVA-SYNC-4001",
  SYNC_EXTERNAL_CHANGE: "NOVA-SYNC-4002",
  SYNC_CONFLICT: "NOVA-SYNC-4003",
  SYNC_MISSING_MAP: "NOVA-SYNC-4004",

  // Build & Output (5xxx)
  BUILD_SOURCE_ERROR: "NOVA-BUILD-5001",
  BUILD_DEPENDENCY_ERROR: "NOVA-BUILD-5002",
  BUILD_OUTPUT_FAILED: "NOVA-BUILD-5003",

  // Preview & Runtime (6xxx)
  RUN_EXCEPTION: "NOVA-RUN-6001",
  RUN_RESOURCE_FAILED: "NOVA-RUN-6002",
  RUN_CONTRACT_VIOLATION: "NOVA-RUN-6003",
  RUN_WRITE_QUEUED: "NOVA-RUN-6004",

  // Media (7xxx)
  MEDIA_UNSUPPORTED: "NOVA-MEDIA-7001",
  MEDIA_CANCELLED: "NOVA-MEDIA-7002",

  // Extensions & Plugins (8xxx)
  EXT_RESOLUTION_FAILED: "NOVA-EXT-8001",
  EXT_PERMISSION_DENIED: "NOVA-EXT-8002",
  EXT_INCOMPATIBLE_API: "NOVA-EXT-8003",

  // Security & secrets (1xxx of the SEC area)
  SEC_SECRET_FOUND: "NOVA-SEC-1001",
  SEC_PRIVATE_KEY_FOUND: "NOVA-SEC-1002",
  SEC_CREDENTIAL_IN_URL: "NOVA-SEC-1003",
  SEC_WEAK_SECRET_ASSIGNMENT: "NOVA-SEC-1004",
  SEC_HIGH_ENTROPY_STRING: "NOVA-SEC-1005",

  // Dependencies & supply chain (1xxx of the DEP area)
  DEP_UNPINNED_DEPENDENCY: "NOVA-DEP-1001",
  DEP_INSTALL_SCRIPT: "NOVA-DEP-1002",
  DEP_MISSING_INTEGRITY: "NOVA-DEP-1003",
  DEP_ADVISORY: "NOVA-DEP-1004",

  // Performance (9xxx)
  PERF_BUDGET_EXCEEDED: "NOVA-PERF-9001",
  PERF_EXPENSIVE_ANIMATION: "NOVA-PERF-9002",

  // System (99xx)
  SYS_WORKER_CRASHED: "NOVA-SYS-9901",
  SYS_JOURNAL_FAILED: "NOVA-SYS-9902",
  SYS_UNKNOWN_ERROR: "NOVA-SYS-9999",
} as const;

/**
 * Format a diagnostic into human-readable canonical string representation:
 * [CODE] (severity) at line:col - message
 */
export function formatDiagnostic(diag: NovaDiagnostic): string {
  const line = diag.range?.start?.line ?? (diag as any).line ?? 0;
  const col = diag.range?.start?.character ?? (diag.range?.start as any)?.col ?? (diag as any).column ?? (diag as any).col ?? 0;
  return `[${diag.code}] (${diag.severity}) at ${line}:${col} - ${diag.message}`;
}

/**
 * Generate a stable diagnostic fingerprint for deduplication:
 * ${diag.code}:${diag.range.start.line}:${diag.range.start.character}
 */
export function getDiagnosticFingerprint(diag: NovaDiagnostic): string {
  const line = diag.range?.start?.line ?? (diag as any).line ?? 0;
  const col = diag.range?.start?.character ?? (diag.range?.start as any)?.col ?? (diag as any).column ?? (diag as any).col ?? 0;
  return `${diag.code}:${line}:${col}`;
}

/**
 * Canonical diagnostic comparator sorting by file URI, start offset/line, and code.
 */
export function compareDiagnostics(a: NovaDiagnostic, b: NovaDiagnostic): number {
  // 1. File URI
  const uriA = a.uri ?? a.file ?? a.primary?.uri ?? "";
  const uriB = b.uri ?? b.file ?? b.primary?.uri ?? "";
  if (uriA !== uriB) {
    return uriA.localeCompare(uriB);
  }

  // 2. Start line / offset
  const lineA = a.range?.start?.line ?? (a as any).line;
  const lineB = b.range?.start?.line ?? (b as any).line;
  if (lineA !== undefined && lineB !== undefined && lineA !== lineB) {
    return lineA - lineB;
  }

  const charA = a.range?.start?.character ?? (a.range?.start as any)?.col ?? (a as any).column ?? (a as any).col;
  const charB = b.range?.start?.character ?? (b.range?.start as any)?.col ?? (b as any).column ?? (b as any).col;
  if (charA !== undefined && charB !== undefined && charA !== charB) {
    return charA - charB;
  }

  const offsetA = a.primary?.start ?? (a as any).start ?? (a as any).offset;
  const offsetB = b.primary?.start ?? (b as any).start ?? (b as any).offset;
  if (offsetA !== undefined && offsetB !== undefined && offsetA !== offsetB) {
    return offsetA - offsetB;
  }

  // 3. Code
  const codeA = a.code ?? "";
  const codeB = b.code ?? "";
  if (codeA !== codeB) {
    return codeA.localeCompare(codeB);
  }

  return 0;
}

/**
 * Human-facing metadata for a single diagnostic code.
 * This is the authoritative, versioned catalog used by `nova explain`,
 * the JSON/SARIF exporters and documentation.
 */
export interface DiagnosticCodeInfo {
  code: string;
  area: string;
  areaName: string;
  defaultSeverity: Severity;
  title: string;
  /** What the diagnostic means. */
  summary: string;
  /** Recommended response / remediation guidance. */
  remedy: string;
  /** Suggested recovery classification for producers of this code. */
  recovery: Recovery;
  /**
   * `"active"` — a real producer emits this code.
   * `"reserved"` — the code is catalogued (so `nova explain` works) but no
   * producer emits it yet; the owning subsystem is still to be built.
   */
  status?: "active" | "reserved";
}

/** Canonical location of the catalog reference, kept as a repo-relative path. */
export const DIAGNOSTIC_DOCS_REF = "research docs/nova_diagnostics_design.md";

/**
 * The frozen initial public catalog (nova_diagnostics_design.md, Section 6).
 * Codes must never be reused for a different meaning once published.
 */
export const DIAGNOSTIC_CATALOG: readonly DiagnosticCodeInfo[] = Object.freeze([
  // Motion and animation (1xxx)
  {
    code: DiagnosticCodes.MOT_INVALID_KEYFRAME,
    area: "MOT",
    areaName: "Motion and animation",
    defaultSeverity: "error",
    title: "Invalid keyframe",
    summary: "A keyframe offset or animated property is malformed or unsupported.",
    remedy: "Use an offset between 0 and 1 (or a percentage string) and animate a known CSS property.",
    recovery: "needs-user-action",
  },
  {
    code: DiagnosticCodes.MOT_UNKNOWN_ANIMATION,
    area: "MOT",
    areaName: "Motion and animation",
    defaultSeverity: "warning",
    title: "Unknown animation",
    summary: "An element references an animation that is not defined in the project motion document.",
    remedy: "Define the animation in nova.project.json under `motion`, or fix the animation name.",
    recovery: "continue",
  },
  {
    code: DiagnosticCodes.MOT_INVALID_TRIGGER,
    area: "MOT",
    areaName: "Motion and animation",
    defaultSeverity: "warning",
    title: "Invalid animation trigger",
    summary: "An animation references a trigger that Nova does not support.",
    remedy: "Use one of: load, scroll, hover, click, focus.",
    recovery: "continue",
  },
  {
    code: DiagnosticCodes.MOT_DUPLICATE_ANIMATION,
    area: "MOT",
    areaName: "Motion and animation",
    defaultSeverity: "warning",
    title: "Duplicate animation name",
    summary: "A motion document defines the same animation name more than once.",
    remedy: "Rename one of the animations so every name is unique.",
    recovery: "continue",
  },

  // Syntax and parsing (1xxx)
  {
    code: DiagnosticCodes.LANG_UNEXPECTED_TOKEN,
    area: "LANG",
    areaName: "Syntax and parsing",
    defaultSeverity: "error",
    title: "Unexpected token",
    summary: "The parser reached a token that cannot appear in this position.",
    remedy:
      "Remove or correct the highlighted token. When a construct is missing, add the expected form shown in the message.",
    recovery: "needs-user-action",
  },
  {
    code: DiagnosticCodes.LANG_MISSING_DELIMITER,
    area: "LANG",
    areaName: "Syntax and parsing",
    defaultSeverity: "error",
    title: "Missing closing delimiter",
    summary: "A block, argument list or grouping was opened but never closed.",
    remedy:
      "Add the missing closing delimiter. Nova only offers an automatic insertion when the parse context makes the intended delimiter unambiguous.",
    recovery: "needs-user-action",
  },
  {
    code: DiagnosticCodes.LANG_UNTERMINATED_STRING,
    area: "LANG",
    areaName: "Syntax and parsing",
    defaultSeverity: "error",
    title: "Unterminated string",
    summary: "A string literal was opened but not closed before the end of the line or file.",
    remedy:
      "Close the string with a matching quote. An automatic close is offered only when the intended value is unambiguous.",
    recovery: "needs-user-action",
  },
  {
    code: DiagnosticCodes.LANG_MALFORMED_BLOCK,
    area: "LANG",
    areaName: "Syntax and parsing",
    defaultSeverity: "error",
    title: "Malformed block",
    summary: "A construct could not be parsed as a valid block; the parser recovered at a safe synchronization point.",
    remedy:
      "Inspect the block body for missing braces, stray tokens or unbalanced delimiters, then repair the reported region.",
    recovery: "needs-user-action",
  },

  // Types, names and semantics (2xxx)
  {
    code: DiagnosticCodes.LANG_UNKNOWN_NAME,
    status: "reserved",
    area: "LANG",
    areaName: "Types, names and semantics",
    defaultSeverity: "error",
    title: "Unknown name",
    summary: "An identifier, animation, property or event handler is not recognized.",
    remedy:
      "Check the spelling, confirm the name is declared or imported, and choose from the suggested replacements.",
    recovery: "needs-user-action",
  },
  {
    code: DiagnosticCodes.LANG_INVALID_PROPERTY_VALUE,
    area: "LANG",
    areaName: "Types, names and semantics",
    defaultSeverity: "error",
    title: "Invalid property value",
    summary: "A property was given a value of the wrong type or outside the accepted set.",
    remedy: "Use a value that matches the expected type and accepted values described in the diagnostic.",
    recovery: "needs-user-action",
  },
  {
    code: DiagnosticCodes.LANG_INVALID_NESTING,
    area: "LANG",
    areaName: "Types, names and semantics",
    defaultSeverity: "error",
    title: "Invalid component nesting",
    summary: "A component was placed inside a parent that cannot contain it.",
    remedy:
      "Move the child to a valid parent or adjust the parent. Both the parent and child locations are reported.",
    recovery: "needs-user-action",
  },
  {
    code: DiagnosticCodes.LANG_DEPRECATED_FEATURE,
    status: "reserved",
    area: "LANG",
    areaName: "Types, names and semantics",
    defaultSeverity: "warning",
    title: "Deprecated language feature",
    summary: "The construct is supported but deprecated.",
    remedy:
      "Migrate to the recommended replacement. A migration fix is offered when the semantics are unambiguous.",
    recovery: "continue",
  },

  {
    code: DiagnosticCodes.LANG_INVALID_ARIA_VALUE,
    area: "LANG",
    areaName: "Types, names and semantics",
    defaultSeverity: "warning",
    title: "Invalid ARIA attribute or role",
    summary:
      "An accessibility attribute or role value is not part of the WAI-ARIA specification and will be ignored by assistive technology.",
    remedy:
      "Use a valid WAI-ARIA attribute (e.g. 'aria_label') or a recognized role (e.g. 'button', 'navigation').",
    recovery: "continue",
  },
  {
    code: DiagnosticCodes.LANG_MISSING_ACCESSIBLE_NAME,
    area: "LANG",
    areaName: "Types, names and semantics",
    defaultSeverity: "warning",
    title: "Missing accessible name",
    summary:
      "An interactive or image element has no programmatically determinable accessible name for assistive technology.",
    remedy:
      "Provide a 'label', 'content', 'title' or 'aria_label' (images require an 'alt' attribute, which may be empty for decorative images).",
    recovery: "continue",
  },
  {
    code: DiagnosticCodes.LANG_A11Y_ISSUE,
    area: "LANG",
    areaName: "Types, names and semantics",
    defaultSeverity: "error",
    title: "Accessibility problem",
    summary:
      "The accessibility audit found a problem the compiler cannot see on its own: an image without an alternative, a heading that skips a level, a control with no name, a duplicate id, or a page with no h1 and no main landmark.",
    remedy:
      "Run 'nova a11y' for the full list. Give the element a name, keep the heading levels in order, and give every page exactly one h1 and a main landmark.",
    recovery: "continue",
  },
  {
    code: DiagnosticCodes.LANG_TREE_DEPTH_EXCEEDED,
    area: "LANG",
    areaName: "Types, names and semantics",
    defaultSeverity: "warning",
    title: "Element tree exceeds the depth limit",
    summary:
      "An element nests deeper than the structural lint limit, which makes the component hard to edit in the visual editor and slow to render.",
    remedy: "Break the deeply nested region into reusable custom components, or flatten unnecessary wrapper elements.",
    recovery: "continue",
  },
  {
    code: DiagnosticCodes.LANG_DUPLICATE_ATTRIBUTE,
    area: "LANG",
    areaName: "Types, names and semantics",
    defaultSeverity: "warning",
    title: "Duplicate attribute name",
    summary: "The same attribute or property key is set more than once on one element; the last value wins.",
    remedy: "Remove the redundant copies so the element carries the attribute exactly once.",
    recovery: "continue",
  },
  {
    code: DiagnosticCodes.LANG_UNKNOWN_ELEMENT,
    area: "LANG",
    areaName: "Types, names and semantics",
    defaultSeverity: "warning",
    title: "Unknown element will render as a div",
    summary:
      "An element tag is not in the Nova element catalog and is not a PascalCase custom component, so it renders as a plain <div>.",
    remedy: "Use a built-in element from the catalog, or name the custom component in PascalCase so it is resolved as one.",
    recovery: "continue",
  },

  // Project, config and assets (3xxx)
  {
    code: DiagnosticCodes.PROJ_MALFORMED_FORMAT,
    area: "PROJ",
    areaName: "Project, config and assets",
    defaultSeverity: "error",
    title: "Malformed or unsupported project format",
    summary: "The project manifest or its schema version is unsupported or is not valid JSON.",
    remedy: "Restore from backup or run a supported migration; do not hand-edit the manifest blindly.",
    recovery: "needs-user-action",
  },
  {
    code: DiagnosticCodes.PROJ_ASSET_NOT_FOUND,
    area: "PROJ",
    areaName: "Project, config and assets",
    defaultSeverity: "error",
    title: "Referenced asset not found",
    summary: "A referenced asset (image, media or file) could not be located.",
    remedy: "Correct the path or pick the asset again. The original reference is preserved.",
    recovery: "needs-user-action",
  },
  {
    code: DiagnosticCodes.PROJ_DUPLICATE_IDENTITY,
    area: "PROJ",
    areaName: "Project, config and assets",
    defaultSeverity: "error",
    title: "Duplicate or invalid component identity",
    summary: "Two components or nodes share an identity, or an identity is invalid.",
    remedy:
      "Give each component a unique identity. Nova regenerates identities only after previewing the consequences.",
    recovery: "needs-user-action",
  },
  {
    code: DiagnosticCodes.PROJ_INVALID_CONFIG,
    area: "PROJ",
    areaName: "Project, config and assets",
    defaultSeverity: "warning",
    title: "Invalid optional configuration",
    summary: "An optional configuration value is invalid; Nova falls back to a default.",
    remedy: "Review the reported setting. The diagnostic states the default behavior Nova will use.",
    recovery: "continue",
  },
  {
    code: DiagnosticCodes.PROJ_EXPIRED_SUPPRESSION,
    area: "PROJ",
    areaName: "Project, config and assets",
    defaultSeverity: "warning",
    title: "Expired diagnostic suppression",
    summary: "A suppression in nova.toml has passed its expiry date, so the diagnostic it silenced is reported again.",
    remedy: "Fix the underlying issue, or extend the suppression's 'expires' date in nova.toml if it is still needed.",
    recovery: "needs-user-action",
  },
  {
    code: DiagnosticCodes.PROJ_UNCOVERED_DATA_SOURCE,
    area: "PROJ",
    areaName: "Project, config and assets",
    defaultSeverity: "warning",
    title: "Data source is not covered by the contract",
    summary: "A data source of the project has no entry in the API contract, so its response is not checked.",
    remedy: "Regenerate the contract ('nova contract generate'), or add the endpoint to it by hand.",
    recovery: "continue",
  },

  // Visual/source synchronization (4xxx)
  {
    code: DiagnosticCodes.SYNC_UNSUPPORTED_SYNTAX,
    area: "SYNC",
    areaName: "Visual/source synchronization",
    defaultSeverity: "warning",
    title: "Unsupported syntax for visual editing",
    summary: "The visual editor cannot fully represent this source construct.",
    remedy: "The source is preserved and editing continues in partial or code-only mode.",
    recovery: "partial-result",
  },
  {
    code: DiagnosticCodes.SYNC_EXTERNAL_CHANGE,
    area: "SYNC",
    areaName: "Visual/source synchronization",
    defaultSeverity: "error",
    title: "Source changed externally",
    summary: "The source changed on disk after an edit was prepared.",
    remedy: "Recompute or merge the change. Nova will not overwrite the newer source.",
    recovery: "needs-user-action",
  },
  {
    code: DiagnosticCodes.SYNC_CONFLICT,
    area: "SYNC",
    areaName: "Visual/source synchronization",
    defaultSeverity: "error",
    title: "Visual/source edit conflict",
    summary: "A visual edit and a source edit conflict.",
    remedy: "Resolve the three-way comparison (base, editor, disk). Destructive writes are blocked until then.",
    recovery: "needs-user-action",
  },
  {
    code: DiagnosticCodes.SYNC_MISSING_MAP,
    area: "SYNC",
    areaName: "Visual/source synchronization",
    defaultSeverity: "error",
    title: "Source mapping unavailable",
    summary: "No source mapping is available for this construct.",
    remedy: "Visual write-back is disabled to avoid unsafe edits; source editing remains available.",
    recovery: "blocked",
  },

  // Build and output (5xxx)
  {
    code: DiagnosticCodes.BUILD_SOURCE_ERROR,
    area: "BUILD",
    areaName: "Build and output",
    defaultSeverity: "error",
    title: "Build source error",
    summary: "The build tool reported an error in source.",
    remedy: "Fix the mapped source location. The underlying tool code is included in the diagnostic details.",
    recovery: "needs-user-action",
  },
  {
    code: DiagnosticCodes.BUILD_DEPENDENCY_ERROR,
    area: "BUILD",
    areaName: "Build and output",
    defaultSeverity: "error",
    title: "Dependency resolution failed",
    summary: "A dependency could not be resolved.",
    remedy: "Install or configure the dependency. The diagnostic shows which import requested it and safe options.",
    recovery: "needs-user-action",
  },
  {
    code: DiagnosticCodes.BUILD_OUTPUT_FAILED,
    area: "BUILD",
    areaName: "Build and output",
    defaultSeverity: "error",
    title: "Output write failed",
    summary: "Production output could not be committed.",
    remedy: "Check filesystem permissions and free space, then retry. The previous output is retained.",
    recovery: "needs-user-action",
  },

  // Preview and runtime (6xxx)
  {
    code: DiagnosticCodes.RUN_EXCEPTION,
    area: "RUN",
    areaName: "Preview and runtime",
    defaultSeverity: "error",
    title: "Preview runtime exception",
    summary: "A preview runtime exception was mapped to source or a component.",
    remedy: "Fix the mapped code. Independent parts of the editor remain usable.",
    recovery: "partial-result",
  },
  {
    code: DiagnosticCodes.RUN_RESOURCE_FAILED,
    area: "RUN",
    areaName: "Preview and runtime",
    defaultSeverity: "warning",
    title: "Resource failed to load",
    summary: "A network or file resource failed to load.",
    remedy: "Check the reported URL or path and its status. Credentials and query secrets are not exposed.",
    recovery: "continue",
  },
  {
    code: DiagnosticCodes.RUN_CONTRACT_VIOLATION,
    area: "RUN",
    areaName: "Preview and runtime",
    defaultSeverity: "error",
    title: "Response does not match the contract",
    summary: "A response does not have the shape the API contract declares.",
    remedy: "Update the backend or regenerate the contract ('nova contract generate'), then reload the page.",
    recovery: "needs-user-action",
  },
  {
    code: DiagnosticCodes.RUN_WRITE_QUEUED,
    area: "RUN",
    areaName: "Preview and runtime",
    defaultSeverity: "info",
    title: "Write queued until the network returns",
    summary: "The browser is offline, so a write was queued instead of being sent.",
    remedy: "The queued write is sent when the browser comes back online. Nothing is lost.",
    recovery: "continue",
  },

  // Media processing (7xxx)
  {
    code: DiagnosticCodes.MEDIA_UNSUPPORTED,
    area: "MEDIA",
    areaName: "Media processing",
    defaultSeverity: "error",
    title: "Unsupported or invalid media",
    summary: "An input media file is invalid or in an unsupported codec/format.",
    remedy: "See the supported formats in the diagnostic; convert only when the conversion is safe.",
    recovery: "needs-user-action",
  },
  {
    code: DiagnosticCodes.MEDIA_CANCELLED,
    area: "MEDIA",
    areaName: "Media processing",
    defaultSeverity: "info",
    title: "Media job cancelled",
    summary: "A media processing job was cancelled by the user or system.",
    remedy: "No action needed; cancellation is not a failure. Re-run the job to process the media.",
    recovery: "continue",
  },

  // Packages, plugins and permissions (8xxx)
  {
    code: DiagnosticCodes.EXT_RESOLUTION_FAILED,
    area: "EXT",
    areaName: "Packages, plugins and permissions",
    defaultSeverity: "error",
    title: "Package resolution failed",
    summary: "A package could not be resolved.",
    remedy: "Check the package name and requested range. The diagnostic shows the dependency path that requested it.",
    recovery: "needs-user-action",
  },
  {
    code: DiagnosticCodes.EXT_PERMISSION_DENIED,
    status: "reserved",
    area: "EXT",
    areaName: "Packages, plugins and permissions",
    defaultSeverity: "error",
    title: "Plugin permission denied",
    summary: "A plugin action was denied by the capability policy.",
    remedy: "Review the requested capability and approve it through the documented permission path.",
    recovery: "blocked",
  },
  {
    code: DiagnosticCodes.EXT_INCOMPATIBLE_API,
    area: "EXT",
    areaName: "Packages, plugins and permissions",
    defaultSeverity: "warning",
    title: "Plugin API version incompatible",
    summary: "A plugin targets an API version that is not available.",
    remedy: "Update the plugin or install a compatible API version; required and available versions are shown.",
    recovery: "continue",
  },

  // Security and secrets
  {
    code: DiagnosticCodes.SEC_SECRET_FOUND,
    area: "SEC",
    areaName: "Security and secrets",
    defaultSeverity: "error",
    title: "Secret found in the working tree",
    summary:
      "A credential-shaped value (an access key, a token) was found in a tracked file. The value itself is never printed or logged.",
    remedy:
      "Remove the credential from the file, rotate it with its provider, and store it in an environment variable or an OS credential store instead.",
    recovery: "needs-user-action",
  },
  {
    code: DiagnosticCodes.SEC_PRIVATE_KEY_FOUND,
    area: "SEC",
    areaName: "Security and secrets",
    defaultSeverity: "error",
    title: "Private key found in the working tree",
    summary:
      "A PEM private key block was found in a tracked file. The key material is never printed or logged.",
    remedy:
      "Delete the key from the file, revoke and replace the key pair, and keep private keys outside the repository.",
    recovery: "needs-user-action",
  },
  {
    code: DiagnosticCodes.SEC_CREDENTIAL_IN_URL,
    area: "SEC",
    areaName: "Security and secrets",
    defaultSeverity: "error",
    title: "Credential embedded in a URL",
    summary:
      "A connection string carries a username and a password. The credentials are never printed or logged.",
    remedy:
      "Move the credentials into environment variables and reference them from the URL at runtime.",
    recovery: "needs-user-action",
  },
  {
    code: DiagnosticCodes.SEC_WEAK_SECRET_ASSIGNMENT,
    area: "SEC",
    areaName: "Security and secrets",
    defaultSeverity: "warning",
    title: "Possible secret in an assignment",
    summary:
      "A variable whose name looks like a credential holds a literal value. This rule has false positives, so the value is only reported as a fingerprint.",
    remedy:
      "If it is a real credential, move it to an environment variable and rotate it. Otherwise suppress the finding with a documented reason.",
    recovery: "needs-user-action",
  },
  {
    code: DiagnosticCodes.SEC_HIGH_ENTROPY_STRING,
    area: "SEC",
    areaName: "Security and secrets",
    defaultSeverity: "warning",
    title: "High-entropy string may be a credential",
    summary:
      "A long, mostly random quoted string was found where credentials usually live. The value is only reported as a fingerprint, never printed.",
    remedy:
      "If it is a real credential, move it to an environment variable and rotate it. Otherwise accept it once in the secret allowlist (nova.security.toml) with a reason.",
    recovery: "continue",
  },

  // Dependencies and supply chain
  {
    code: DiagnosticCodes.DEP_UNPINNED_DEPENDENCY,
    area: "DEP",
    areaName: "Dependencies and supply chain",
    defaultSeverity: "warning",
    title: "Dependency is not pinned to a registry version",
    summary:
      "A dependency is declared with a range, a wildcard or a non-registry source, so the installed code is not reproducible from the manifest alone.",
    remedy:
      "Pin the dependency to an exact registry version, or accept the finding with a documented reason in nova.toml.",
    recovery: "continue",
  },
  {
    code: DiagnosticCodes.DEP_INSTALL_SCRIPT,
    area: "DEP",
    areaName: "Dependencies and supply chain",
    defaultSeverity: "warning",
    title: "Dependency runs an install script",
    summary:
      "A dependency declares a preinstall/install/postinstall script, which executes with the privileges of the developer during installation.",
    remedy:
      "Confirm the dependency is trusted, or accept the finding with a documented reason in nova.toml.",
    recovery: "continue",
  },
  {
    code: DiagnosticCodes.DEP_MISSING_INTEGRITY,
    area: "DEP",
    areaName: "Dependencies and supply chain",
    defaultSeverity: "error",
    title: "Lockfile entry without an integrity hash",
    summary:
      "A resolved package in the lockfile has no integrity hash, so a tampered tarball could not be detected.",
    remedy: "Reinstall the dependency so the lockfile is written with the integrity hash, and commit the lockfile.",
    recovery: "needs-user-action",
  },
  {
    code: DiagnosticCodes.DEP_ADVISORY,
    area: "DEP",
    areaName: "Dependencies and supply chain",
    defaultSeverity: "error",
    title: "Dependency advisory",
    summary:
      "The dependency audit reported a known vulnerability for a package of this project. The affected versions are named, the advisory text is not logged.",
    remedy:
      "Upgrade the affected dependency, or accept the advisory with a documented reason and an expiry date in nova.toml.",
    recovery: "needs-user-action",
  },

  // Performance and quality (9xxx)
  {
    code: DiagnosticCodes.PERF_BUDGET_EXCEEDED,
    area: "PERF",
    areaName: "Performance and quality",
    defaultSeverity: "warning",
    title: "Performance budget exceeded",
    summary: "An asset or bundle exceeds the configured size budget.",
    remedy: "Reduce the asset or bundle. The diagnostic shows the measured size and the configured threshold.",
    recovery: "continue",
  },
  {
    code: DiagnosticCodes.PERF_EXPENSIVE_ANIMATION,
    area: "PERF",
    areaName: "Performance and quality",
    defaultSeverity: "warning",
    title: "Expensive animation",
    summary: "An animation is likely to trigger expensive layout or paint work.",
    remedy:
      "Profile the animation and prefer cheaper properties such as transform and opacity. This is guidance, not a guaranteed fix.",
    recovery: "continue",
  },

  // Nova internal/platform failures (99xx)
  {
    code: DiagnosticCodes.SYS_WORKER_CRASHED,
    area: "SYS",
    areaName: "Nova internal/platform failures",
    defaultSeverity: "error",
    title: "Background worker crashed",
    summary: "A background worker stopped unexpectedly.",
    remedy:
      "The worker is restarted automatically and buffers are preserved. A redacted log ID is attached for support.",
    recovery: "retryable",
  },
  {
    code: DiagnosticCodes.SYS_JOURNAL_FAILED,
    area: "SYS",
    areaName: "Nova internal/platform failures",
    defaultSeverity: "error",
    title: "Recovery journal failure",
    summary: "The recovery journal could not be committed.",
    remedy: "Risky write-back is stopped. Export a recovery copy of unsaved content if possible.",
    recovery: "needs-user-action",
  },
  {
    code: DiagnosticCodes.SYS_UNKNOWN_ERROR,
    area: "SYS",
    areaName: "Nova internal/platform failures",
    defaultSeverity: "error",
    title: "Unexpected platform error",
    summary: "An unexpected internal error occurred without a more specific code.",
    remedy: "Retry the operation, then report the redacted log ID if the problem persists.",
    recovery: "needs-user-action",
  },
]);

const CATALOG_BY_CODE: ReadonlyMap<string, DiagnosticCodeInfo> = new Map(
  DIAGNOSTIC_CATALOG.map((info) => [info.code, info])
);

const CATALOG_BY_CONST_KEY: ReadonlyMap<string, string> = new Map(
  Object.entries(DiagnosticCodes).map(([key, code]) => [key, code])
);

/** Look up catalog metadata for an exact canonical code (e.g. "NOVA-LANG-2001"). */
export function getDiagnosticCodeInfo(code: string): DiagnosticCodeInfo | undefined {
  return CATALOG_BY_CODE.get(code);
}

/** List all catalog entries, optionally filtered by area (e.g. "LANG"). */
export function listDiagnosticCodes(area?: string): readonly DiagnosticCodeInfo[] {
  if (!area) return DIAGNOSTIC_CATALOG;
  const normalized = area.trim().toUpperCase();
  return DIAGNOSTIC_CATALOG.filter((info) => info.area === normalized);
}

/**
 * Resolve flexible user input to a canonical catalog code.
 * Accepts `NOVA-LANG-2001`, `nova-lang-2001`, `LANG-2001`, `2001`, and the
 * constant key `LANG_UNEXPECTED_TOKEN`.
 */
export function resolveDiagnosticCode(input: string): string | undefined {
  if (typeof input !== "string") return undefined;
  const raw = input.trim();
  if (raw === "") return undefined;

  if (CATALOG_BY_CODE.has(raw)) return raw;

  const upper = raw.toUpperCase();

  const byConstKey = CATALOG_BY_CONST_KEY.get(upper);
  if (byConstKey) return byConstKey;

  const hyphenated = upper.replace(/_/g, "-");
  if (CATALOG_BY_CODE.has(hyphenated)) return hyphenated;

  if (/^\d{4}$/.test(upper)) {
    for (const info of DIAGNOSTIC_CATALOG) {
      if (info.code.endsWith(`-${upper}`)) return info.code;
    }
    return undefined;
  }

  if (/^NOVA-[A-Z]+-\d+$/.test(hyphenated)) return undefined;
  if (/^[A-Z]+-\d+$/.test(hyphenated)) {
    const withPrefix = `NOVA-${hyphenated}`;
    if (CATALOG_BY_CODE.has(withPrefix)) return withPrefix;
  }

  return undefined;
}

// ---------------------------------------------------------------------------
// Quick-fix execution engine (GAP-DIAG-02)
//
// Pure, dependency-free helpers that validate and apply structured TextEdits
// with version/hash guards and byte-exact inversion. Applying is side-effect
// free; persisting the result is the caller's responsibility (see web-engine).
// ---------------------------------------------------------------------------

export type ApplyRejectionReason =
  | "no-edits"
  | "not-applicable"
  | "stale-version"
  | "stale-hash"
  | "out-of-bounds"
  | "overlapping-edits"
  | "wrong-target";

export interface ApplyContext {
  /** Current buffer document version, when known. */
  documentVersion?: number;
  /** Hash of the current buffer text (see computeTextHash), when known. */
  textHash?: string;
  /**
   * The document the edits must target. When set, edits that belong to a
   * *different* document are ignored — applying them to this buffer would
   * corrupt it.
   */
  uri?: string;
}

/** Do two edit/buffer uris denote the same document? */
function sameTargetUri(a: string, b: string): boolean {
  if (a === b) return true;
  const norm = (value: string): string =>
    value.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");
  const left = norm(a);
  const right = norm(b);
  if (left === right) return true;
  // An absolute path and a project-relative path to the same file differ in
  // prefix only.
  return left.endsWith(`/${right}`) || right.endsWith(`/${left}`);
}

export type ApplyResult =
  | { ok: true; text: string; inverse: TextEdit[]; applied: TextEdit[] }
  | { ok: false; reason: ApplyRejectionReason; message: string };

function fnv1a32(input: string, seed: number): number {
  let h = seed >>> 0;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/**
 * Deterministic, dependency-free text hash used for stale-fix detection.
 * Not cryptographic; two independent 32-bit FNV-1a passes rendered as 16 hex chars.
 */
export function computeTextHash(text: string): string {
  const a = fnv1a32(text, 0x811c9dc5);
  const b = fnv1a32(text, 0x811c9dc5 ^ 0x9e3779b9);
  return a.toString(16).padStart(8, "0") + b.toString(16).padStart(8, "0");
}

export function sortEditsAscending(edits: TextEdit[]): TextEdit[] {
  return [...edits].sort((a, b) => a.start - b.start || a.end - b.end);
}

export function sortEditsDescending(edits: TextEdit[]): TextEdit[] {
  return [...edits].sort((a, b) => b.start - a.start || b.end - a.end);
}

export function validateTextEdits(
  edits: TextEdit[],
  sourceLength: number
): { ok: true } | { ok: false; reason: ApplyRejectionReason; message: string } {
  for (const edit of edits) {
    if (edit.start < 0 || edit.end < 0 || edit.start > edit.end || edit.end > sourceLength) {
      return {
        ok: false,
        reason: "out-of-bounds",
        message: `Edit range [${edit.start}, ${edit.end}) is out of bounds for source length ${sourceLength}.`,
      };
    }
  }
  const sorted = sortEditsAscending(edits);
  for (let i = 1; i < sorted.length; i++) {
    const prev = sorted[i - 1];
    const cur = sorted[i];
    if (cur.start < prev.end) {
      return {
        ok: false,
        reason: "overlapping-edits",
        message: `Edits overlap: [${prev.start}, ${prev.end}) and [${cur.start}, ${cur.end}).`,
      };
    }
  }
  return { ok: true };
}

/**
 * Validate and apply a CodeAction's edits to `source`.
 * Returns the new text plus an inverse action's edits that restore the exact
 * prior content when applied to the result.
 */
export function applyCodeAction(action: CodeAction, source: string, ctx: ApplyContext = {}): ApplyResult {
  if (
    !action ||
    action.applicability === "manual" ||
    action.kind === "open-help" ||
    !action.edits ||
    action.edits.length === 0
  ) {
    return {
      ok: false,
      reason: "no-edits",
      message: `Action '${action ? action.id : "?"}' has no structured edits to apply.`,
    };
  }

  // Scope the edits to the target document: a multi-file action must never
  // have another file's edits written into this buffer.
  let edits = action.edits;
  if (ctx.uri !== undefined && ctx.uri !== "") {
    const scoped = edits.filter((edit) => sameTargetUri(edit.uri, ctx.uri as string));
    if (scoped.length === 0) {
      return {
        ok: false,
        reason: "wrong-target",
        message: `Action '${action.id}' has no edits for '${ctx.uri}'.`,
      };
    }
    edits = scoped;
  } else {
    const targets = new Set(edits.map((edit) => edit.uri));
    if (targets.size > 1) {
      return {
        ok: false,
        reason: "wrong-target",
        message: `Action '${action.id}' edits ${targets.size} documents; a target uri is required to apply it.`,
      };
    }
  }

  if (ctx.documentVersion !== undefined) {
    for (const edit of edits) {
      if (edit.expectedDocumentVersion !== undefined && edit.expectedDocumentVersion !== ctx.documentVersion) {
        return {
          ok: false,
          reason: "stale-version",
          message: `Edit expects document version ${edit.expectedDocumentVersion} but the current version is ${ctx.documentVersion}.`,
        };
      }
    }
  }

  if (ctx.textHash !== undefined) {
    for (const edit of edits) {
      if (edit.expectedTextHash !== undefined && edit.expectedTextHash !== ctx.textHash) {
        return {
          ok: false,
          reason: "stale-hash",
          message: "Edit expects a different text hash; the buffer changed since the fix was prepared.",
        };
      }
    }
  }

  const validation = validateTextEdits(edits, source.length);
  if (!validation.ok) return validation;

  const ascending = sortEditsAscending(edits);
  const inverse: TextEdit[] = [];
  let out = "";
  let last = 0;
  let delta = 0;
  for (const edit of ascending) {
    out += source.slice(last, edit.start);
    const outStart = edit.start + delta;
    out += edit.newText;
    inverse.push({
      uri: edit.uri,
      start: outStart,
      end: outStart + edit.newText.length,
      newText: source.slice(edit.start, edit.end),
    });
    delta += edit.newText.length - (edit.end - edit.start);
    last = edit.end;
  }
  out += source.slice(last);

  return { ok: true, text: out, inverse, applied: ascending };
}

/** Apply a set of inverse edits (from a prior applyCodeAction) to restore text. */
export function applyUndoEdits(inverse: TextEdit[], currentText: string): ApplyResult {
  const undoAction: CodeAction = {
    id: "undo-fix",
    title: "Undo fix",
    kind: "quickfix",
    risk: "safe",
    applicability: "exact",
    edits: inverse,
  };
  return applyCodeAction(undoAction, currentText);
}

export * from "./suppressions.js";
