/**
 * Diagnostic suppressions (GAP-DIAG-06) — the `nova.toml` contract.
 *
 * A project may silence or downgrade specific diagnostic codes:
 *
 * ```toml
 * [diagnostics]
 * "NOVA-LANG-2006" = "off"          # silence a code
 * "NOVA-PERF-9002" = "warning"       # downgrade a code
 *
 * [[suppressions]]
 * code = "NOVA-LANG-1002"
 * path = "src/legacy.nv"              # optional: only in this file
 * reason = "legacy screen, tracked in #412"
 * expires = "2026-12-31"             # optional: the suppression expires
 * ```
 *
 * Rules:
 * - **Fatal security / integrity codes cannot be suppressed** — a project may
 *   not silence the codes that protect it.
 * - **Security and dependency findings need a documented reason** — they may be
 *   suppressed, but only with an explicit `[[suppressions]]` entry that says
 *   why. A blanket `"off"` is rejected, so a finding is never silently ignored.
 * - **Expired suppressions resurface**: the diagnostic comes back and the
 *   project is told the suppression has expired.
 * - An unknown code in the config is reported rather than ignored.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { parse as parseToml } from "smol-toml";
import type { Diagnostic, Severity } from "./index.js";

export const SUPPRESSION_CONFIG_FILE = "nova.toml";

/** A single suppression entry. */
export interface SuppressionEntry {
  code: string;
  /** Only suppress in this project-relative path (optional). */
  path?: string;
  /** Why the suppression exists (optional, but recommended). */
  reason?: string;
  /** ISO date after which the suppression no longer applies (optional). */
  expires?: string;
}

export interface SuppressionConfig {
  /** Per-code severity overrides; `"off"` means the code is silenced. */
  severities: Record<string, Severity | "off">;
  /** Explicit suppression entries. */
  suppressions: SuppressionEntry[];
  /** Codes in the config that are not in the catalog. */
  unknownCodes: string[];
  /** Problems found while parsing the config. */
  problems: string[];
}

export interface ApplySuppressionsResult {
  diagnostics: Diagnostic[];
  /** Codes whose severity was changed by the config. */
  downgraded: string[];
  /** Codes that were silenced by the config. */
  silenced: string[];
  /** Suppressions that have expired (the diagnostic resurfaces). */
  expired: string[];
  /** Suppressions that could not be applied (fatal code, unknown code). */
  rejected: string[];
}

/**
 * Codes that may never be silenced: security and integrity failures would let
 * a project hide a broken or unsafe state from its own checks.
 */
const NON_SUPPRESSIBLE_CODES = new Set([
  // The worker crashed / the crash-safe journal failed: the project's own
  // integrity guarantees are in question.
  "NOVA-SYS-9901",
  "NOVA-SYS-9902",
]);

function isNonSuppressible(code: string): boolean {
  return NON_SUPPRESSIBLE_CODES.has(code);
}

/**
 * Codes whose findings must be dispositioned with a documented reason
 * (GAP-SEC-03, DEP-2): a security or dependency finding may be accepted, but
 * never silently.
 */
function requiresDocumentedReason(code: string): boolean {
  return code.startsWith("NOVA-SEC-") || code.startsWith("NOVA-DEP-");
}

const VALID_SEVERITIES = new Set(["error", "warning", "info", "hint", "off"]);

function emptyConfig(): SuppressionConfig {
  return { severities: {}, suppressions: [], unknownCodes: [], problems: [] };
}

/**
 * Parse the `nova.toml` suppression config. Never throws: a malformed config
 * is reported through `problems` so the user sees what went wrong.
 */
export function parseSuppressions(tomlText: string): SuppressionConfig {
  const config = emptyConfig();
  let parsed: Record<string, unknown>;
  try {
    parsed = parseToml(tomlText) as Record<string, unknown>;
  } catch (err) {
    config.problems.push(
      `Could not parse ${SUPPRESSION_CONFIG_FILE}: ${err instanceof Error ? err.message : String(err)}`
    );
    return config;
  }

  const diagnosticsSection = parsed["diagnostics"];
  if (diagnosticsSection !== undefined) {
    if (typeof diagnosticsSection !== "object" || diagnosticsSection === null) {
      config.problems.push("[diagnostics] must be a table of code = severity.");
    } else {
      for (const [code, value] of Object.entries(diagnosticsSection as Record<string, unknown>)) {
        if (typeof value !== "string" || !VALID_SEVERITIES.has(value)) {
          config.problems.push(
            `Invalid severity for '${code}': expected one of error, warning, info, hint, off.`
          );
          continue;
        }
        config.severities[code] = value as Severity | "off";
      }
    }
  }

  const suppressionSection = parsed["suppressions"];
  if (suppressionSection !== undefined) {
    const entries = Array.isArray(suppressionSection)
      ? suppressionSection
      : [suppressionSection];
    for (const raw of entries) {
      if (typeof raw !== "object" || raw === null) {
        config.problems.push("[[suppressions]] entries must be tables.");
        continue;
      }
      const entry = raw as Record<string, unknown>;
      const code = typeof entry["code"] === "string" ? entry["code"] : "";
      if (code === "") {
        config.problems.push("[[suppressions]] entries need a 'code'.");
        continue;
      }
      config.suppressions.push({
        code,
        ...(typeof entry["path"] === "string" ? { path: entry["path"] } : {}),
        ...(typeof entry["reason"] === "string" ? { reason: entry["reason"] } : {}),
        ...(typeof entry["expires"] === "string" ? { expires: entry["expires"] } : {}),
      });
    }
  }

  return config;
}

/** Load `nova.toml` from a project directory (no file → an empty config). */
export function loadSuppressions(projectDir: string): SuppressionConfig {
  const file = path.join(projectDir, SUPPRESSION_CONFIG_FILE);
  try {
    if (!fs.existsSync(file)) return emptyConfig();
    return parseSuppressions(fs.readFileSync(file, "utf-8"));
  } catch (err) {
    const config = emptyConfig();
    config.problems.push(
      `Could not read ${SUPPRESSION_CONFIG_FILE}: ${err instanceof Error ? err.message : String(err)}`
    );
    return config;
  }
}

/** Is a suppression past its expiry date? */
export function isExpired(expires: string | undefined, now: number): boolean {
  if (expires === undefined) return false;
  const time = Date.parse(expires);
  if (Number.isNaN(time)) return false;
  return time < now;
}

/**
 * Apply a suppression config to a diagnostic list.
 *
 * - `"off"` severities silence the code entirely.
 * - A severity override changes the code's severity (and impact).
 * - A matching `[[suppressions]]` entry silences the code (optionally only in
 *   one path) — unless it has expired, in which case the diagnostic resurfaces
 *   and an "expired suppression" diagnostic is added.
 * - Fatal security/integrity codes are never silenced.
 */
export function applySuppressions(
  diagnostics: Diagnostic[],
  config: SuppressionConfig,
  options: { now?: number; catalogCodes?: Set<string> } = {}
): ApplySuppressionsResult {
  const now = options.now ?? Date.now();
  const result: ApplySuppressionsResult = {
    diagnostics: [],
    downgraded: [],
    silenced: [],
    expired: [],
    rejected: [],
  };

  const known = options.catalogCodes;
  for (const code of Object.keys(config.severities)) {
    if (known && !known.has(code)) config.unknownCodes.push(code);
  }
  for (const entry of config.suppressions) {
    if (known && !known.has(entry.code)) config.unknownCodes.push(entry.code);
  }

  for (const diagnostic of diagnostics) {
    const code = diagnostic.code;

    if (isNonSuppressible(code)) {
      const override = config.severities[code];
      const entry = config.suppressions.find((s) => s.code === code);
      if (override === "off" || entry !== undefined) {
        result.rejected.push(code);
      }
      result.diagnostics.push(diagnostic);
      continue;
    }

    const override = config.severities[code];
    if (override === "off") {
      if (requiresDocumentedReason(code)) {
        // Silencing a security or dependency finding wholesale is not allowed:
        // it has to be accepted one by one, with a documented reason.
        result.rejected.push(code);
        result.diagnostics.push(diagnostic);
        continue;
      }
      result.silenced.push(code);
      continue;
    }
    if (override !== undefined) {
      result.downgraded.push(code);
      result.diagnostics.push({
        ...diagnostic,
        severity: override,
        impact: override === "error" ? "blocking" : override === "warning" ? "degraded" : "advisory",
      });
      continue;
    }

    const entry = config.suppressions.find((s) => {
      if (s.code !== code) return false;
      if (s.path === undefined) return true;
      const uri = diagnostic.primary?.uri ?? "";
      return uri.endsWith(s.path) || uri.includes(`/${s.path}`);
    });
    if (entry !== undefined) {
      if (isExpired(entry.expires, now)) {
        // The suppression has expired: the diagnostic resurfaces and the user is
        // told about it.
        result.expired.push(code);
        result.diagnostics.push({
          ...diagnostic,
          origin: diagnostic.origin,
          severity: diagnostic.severity,
        });
        result.diagnostics.push({
          id: `diag-expired-suppression-${code}`,
          code: "NOVA-PROJ-3005",
          severity: "warning",
          impact: "advisory",
          recovery: "needs-user-action",
          origin: "nova-diagnostics",
          title: "Expired diagnostic suppression",
          message: `The suppression for '${code}'${
            entry.expires ? ` expired on ${entry.expires}` : ""
          }; the diagnostic is reported again.`,
          fingerprint: `fp:expired-suppression:${code}`,
          projectRevision: diagnostic.projectRevision,
          documentVersion: diagnostic.documentVersion,
          primary: diagnostic.primary ?? { uri: "", start: 0, end: 0 },
        });
        continue;
      }
      if (requiresDocumentedReason(code) && !(entry.reason ?? "").trim()) {
        // Accepting a security or dependency finding needs a documented reason
        // (DEP-2). Without one the finding stays and the user is told why.
        result.rejected.push(code);
        result.diagnostics.push(diagnostic);
        continue;
      }
      result.silenced.push(code);
      continue;
    }

    result.diagnostics.push(diagnostic);
  }

  return result;
}
