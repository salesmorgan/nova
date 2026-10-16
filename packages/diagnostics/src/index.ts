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

export interface Diagnostic {
  id: string;
  code: string;
  severity: Severity;
  impact: Impact;
  recovery: Recovery;
  title: string;
  message: string;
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

  // Project & Assets (3xxx)
  PROJ_MALFORMED_FORMAT: "NOVA-PROJ-3001",
  PROJ_ASSET_NOT_FOUND: "NOVA-PROJ-3002",
  PROJ_DUPLICATE_IDENTITY: "NOVA-PROJ-3003",
  PROJ_INVALID_CONFIG: "NOVA-PROJ-3004",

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

  // Media (7xxx)
  MEDIA_UNSUPPORTED: "NOVA-MEDIA-7001",
  MEDIA_CANCELLED: "NOVA-MEDIA-7002",

  // Extensions & Plugins (8xxx)
  EXT_RESOLUTION_FAILED: "NOVA-EXT-8001",
  EXT_PERMISSION_DENIED: "NOVA-EXT-8002",
  EXT_INCOMPATIBLE_API: "NOVA-EXT-8003",

  // Performance (9xxx)
  PERF_BUDGET_EXCEEDED: "NOVA-PERF-9001",
  PERF_EXPENSIVE_ANIMATION: "NOVA-PERF-9002",

  // System (99xx)
  SYS_WORKER_CRASHED: "NOVA-SYS-9901",
  SYS_JOURNAL_FAILED: "NOVA-SYS-9902",
  SYS_UNKNOWN_ERROR: "NOVA-SYS-9999",
} as const;
