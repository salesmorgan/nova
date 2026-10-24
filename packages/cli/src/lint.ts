import * as fs from "node:fs";
import * as path from "node:path";
import { Tokenizer, Parser, collectAccessibilityDiagnostics, collectLintDiagnostics } from "@nova/language";
import type { Diagnostic } from "@nova/diagnostics";
import { computeTextHash } from "@nova/diagnostics";
import { applyFix } from "@nova/web-engine";
import { listNovaFilesCached } from "@nova/web-engine";

/**
 * The linter (F-09): `nova lint` parses every .nv source, reports parse
 * diagnostics verbatim, then runs the accessibility pass and the structural
 * lint rules over each element tree. Unlike `nova check` it does not apply
 * nova.toml suppressions: lint output is advisory, not a gate on release.
 */

export interface LintFinding {
  diagnostic: Diagnostic;
  file: string;
}

export interface LintProjectOptions {
  /** Allowed warnings before the command fails (default 0). */
  maxWarnings?: number;
  /** Offer fixes instead of only reporting them (dry-run when not applying). */
  fix?: boolean;
  /** With `fix`, write the fixes to disk (default: dry-run). */
  apply?: boolean;
  /** Only offer/apply fixes for this diagnostic code. */
  code?: string;
}

export interface LintProjectResult {
  exitCode: number;
  output: string;
  errors: LintFinding[];
  warnings: LintFinding[];
  findings: LintFinding[];
  /** Findings that carry an offered CodeAction (with `--fix`). */
  fixCandidates: Array<{ file: string; actionId: string; title: string; code: string }>;
  /** Fixes actually written (only with `--fix --apply`). */
  appliedFixes: Array<{ file: string; actionId: string; title: string }>;
}

/** Every .nv file in the project, capped for bounded runs. */
function listLintTargetFiles(projectDir: string): string[] {
  const all = listNovaFilesCached(projectDir);
  return all
    .filter((file) => {
      const relative = path.relative(path.resolve(projectDir), path.resolve(file));
      if (relative.startsWith("..") || path.isAbsolute(relative)) return false;
      return !relative.split(path.sep).some((segment) => segment.startsWith("."));
    })
    .slice(0, 2000)
    .sort();
}

export function lintProjectFiles(projectDir: string, options: LintProjectOptions = {}): LintProjectResult {
  const root = path.resolve(projectDir);
  if (!fs.existsSync(path.join(root, "nova.project.json"))) {
    return {
      exitCode: 2,
      output: "Error: No nova.project.json found. Run this inside a Nova project.",
      errors: [],
      warnings: [],
      findings: [],
      fixCandidates: [],
      appliedFixes: [],
    };
  }

  const files = listLintTargetFiles(root);
  const findings: LintFinding[] = [];

  for (const file of files) {
    const relative = path.relative(root, file).split(path.sep).join("/");
    if (relative.startsWith("..") || relative === "") continue;

    const emit = (diagnostics: Diagnostic[]) => {
      for (const diagnostic of diagnostics) findings.push({ diagnostic, file: relative });
    };

    const parsed = new Parser(new Tokenizer(fs.readFileSync(file, "utf-8")).tokenize(), relative, 1, 1).parse();
    emit(parsed.diagnostics);

    if (parsed.diagnostics.some((d) => d.severity === "error") || !parsed.root) continue;

    emit(collectAccessibilityDiagnostics(parsed.root, relative, 1, 1));
    emit(collectLintDiagnostics(parsed.root, relative, { version: 1, projectRevision: 1 }));
  }

  const errors = findings.filter((f) => f.diagnostic.severity === "error");
  const warnings = findings.filter((f) => f.diagnostic.severity === "warning");

  const maxWarnings = options.maxWarnings;
  let exitCode = 0;
  if (errors.length > 0) exitCode = 1;
  if (errors.length === 0 && maxWarnings !== undefined && warnings.length > maxWarnings) exitCode = 1;

  // `--fix`: offer the diagnostics' CodeActions; with `--apply` write them
  // (journal-backed atomic writes via web-engine's applyFix). One fix per
  // file-application keeps the offsets valid because each application
  // re-reads the file from disk.
  const fixCandidates: LintProjectResult["fixCandidates"] = [];
  const appliedFixes: LintProjectResult["appliedFixes"] = [];
  if (options.fix) {
    for (const finding of findings) {
      for (const action of finding.diagnostic.fixes ?? []) {
        if ((action as { applicability?: string }).applicability === "manual") continue;
        if (!action.edits || action.edits.length === 0) continue;
        if (options.code && finding.diagnostic.code !== options.code) continue;
        fixCandidates.push({ file: finding.file, actionId: action.id, title: action.title, code: finding.diagnostic.code });
      }
    }
    if (options.apply) {
      for (const candidate of fixCandidates) {
        const file = files.find((f) => path.relative(root, f).split(path.sep).join("/") === candidate.file);
        if (!file) continue;
        // Re-read the diagnostic's action straight from the finding list.
        const finding = findings.find(
          (f) => f.file === candidate.file && (f.diagnostic.fixes ?? []).some((a) => a.id === candidate.actionId)
        );
        if (!finding) continue;
        const action = (finding.diagnostic.fixes ?? []).find((a) => a.id === candidate.actionId)!;
        // Stamp the offered edits with the current file hash: a file that
        // changed between the lint pass and the application is refused (the
        // offsets no longer describe the content), never half-applied.
        const text = fs.readFileSync(file, "utf-8");
        const hash = computeTextHash(text);
        const stampable = action as unknown as { edits: Array<{ expectedTextHash?: string; start: number; end: number }> };
        const inBounds = stampable.edits.every((edit) => edit.start >= 0 && edit.end <= text.length && edit.start <= edit.end);
        if (!inBounds) continue;
        for (const edit of stampable.edits) edit.expectedTextHash = hash;
        const result = applyFix({
          projectDir: root,
          uri: candidate.file,
          action,
          documentVersion: (finding.diagnostic as { documentVersion?: number }).documentVersion,
        });
        if (result.ok) {
          appliedFixes.push({ file: candidate.file, actionId: candidate.actionId, title: candidate.title });
        }
        // A refusals (stale hash, overlap) is reported, not retried: the next
        // pass of `nova lint` will re-offer the fix against fresh offsets.
      }
    }
  }

  const lines: string[] = [];
  lines.push(`Linted ${files.length} file(s).`);
  if (findings.length === 0) {
    lines.push("No lint findings.");
  } else {
    for (const finding of findings) {
      lines.push(
        `${finding.diagnostic.severity}  ${finding.file}: [${finding.diagnostic.code}] ${finding.diagnostic.title} - ${finding.diagnostic.message}`
      );
    }
  }
  if (options.fix) {
    if (fixCandidates.length === 0) {
      lines.push("No automatic fixes are offered for these findings.");
    } else if (!options.apply) {
      lines.push("");
      lines.push(`${fixCandidates.length} fix(es) offered (dry run). Re-run with --fix --apply to write them.`);
      for (const candidate of fixCandidates) {
        lines.push(`fix  ${candidate.file}: ${candidate.title}`);
      }
    } else {
      lines.push("");
      lines.push(`${appliedFixes.length} of ${fixCandidates.length} offered fix(es) applied.`);
      for (const applied of appliedFixes) {
        lines.push(`applied  ${applied.file}: ${applied.title}`);
      }
      const failed = fixCandidates.length - appliedFixes.length;
      if (failed > 0) {
        lines.push(`${failed} fix(es) were refused (stale/overlapping) and are still offered.`);
        exitCode = 1;
      }
    }
  }
  lines.push("");
  lines.push(`${errors.length} error(s), ${warnings.length} warning(s).`);
  if (exitCode === 1 && maxWarnings !== undefined) {
    lines.push(`(max-warnings: ${maxWarnings})`);
  }

  return { exitCode, output: lines.join("\n"), errors, warnings, findings, fixCandidates, appliedFixes };
}
