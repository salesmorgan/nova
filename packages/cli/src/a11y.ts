import * as fs from "node:fs";
import * as path from "node:path";
import { Tokenizer, Parser, collectPageAccessibilityDiagnostics } from "@nova/language";
import type { Diagnostic } from "@nova/diagnostics";

/**
 * The accessibility audit (F-41).
 *
 * `nova a11y` audits the project the same way the compiler sees it: over
 * the element trees, so the rules are exact and no HTML parser is needed.
 */

export interface A11yCommandResult {
  ok: boolean;
  output: string;
  exitCode: number;
}

export interface A11yCommandOptions {
  json?: boolean;
  /** The project root. Defaults to the current directory. */
  cwd?: string;
  /** Fail on warnings too. */
  strict?: boolean;
}

/** Every .nv file in the project. */
function findSourceFiles(root: string): string[] {
  const found: string[] = [];
  const skip = new Set(["node_modules", "dist", ".git", ".nova", "tmp", "coverage"]);
  const walk = (dir: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".") || skip.has(entry.name)) continue;
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(abs);
      else if (entry.isFile() && entry.name.endsWith(".nv")) found.push(abs);
    }
  };
  walk(root);
  return found.sort();
}

export function a11yProjectResult(
  projectDir: string,
  options: A11yCommandOptions = {}
): A11yCommandResult {
  const root = path.resolve(projectDir);
  if (!fs.existsSync(path.join(root, "nova.project.json"))) {
    return {
      ok: false,
      exitCode: 2,
      output: "Error: No nova.project.json found. Run this inside a Nova project.",
    };
  }

  const files = findSourceFiles(root);
  if (files.length === 0) {
    return { ok: true, exitCode: 0, output: "No .nv sources to audit." };
  }

  const findings: (Diagnostic & { file: string })[] = [];
  for (const file of files) {
    const relative = path.relative(root, file).split(path.sep).join("/");
    let tree: any;
    try {
      const source = fs.readFileSync(file, "utf-8");
      const parsed = new Parser(new Tokenizer(source).tokenize(), relative, 1, 1).parse();
      tree = parsed.root;
    } catch (err: any) {
      findings.push({
        file: relative,
        id: `diag-a11y-parse-${relative}`,
        code: "NOVA-LANG-2007",
        severity: "error",
        impact: "blocking",
        recovery: "needs-user-action",
        origin: "nova-language",
        title: "The file could not be parsed",
        message: err?.message || String(err),
        fingerprint: `fp:NOVA-LANG-2007:${relative}:parse`,
        projectRevision: 1,
        primary: { uri: relative, start: 0, end: 0 },
      });
      continue;
    }
    if (!tree) continue;
    for (const diagnostic of collectPageAccessibilityDiagnostics(tree, { uri: relative, version: 1, projectRevision: 1 })) {
      findings.push({ ...diagnostic, file: relative });
    }
  }

  const errors = findings.filter((finding) => finding.severity === "error");
  const warnings = findings.filter((finding) => finding.severity === "warning");
  const failed = errors.length > 0 || (options.strict === true && warnings.length > 0);

  if (options.json) {
    return {
      ok: !failed,
      exitCode: failed ? 1 : 0,
      output: JSON.stringify(
        {
          success: !failed,
          files: files.length,
          errors: errors.length,
          warnings: warnings.length,
          findings,
        },
        null,
        2
      ),
    };
  }

  const lines: string[] = [];
  lines.push(`Audited ${files.length} file${files.length === 1 ? "" : "s"}.`);
  if (findings.length === 0) {
    lines.push("No accessibility problems found.");
    return { ok: true, exitCode: 0, output: lines.join("\n") };
  }
  for (const finding of findings) {
    const mark = finding.severity === "error" ? "error" : "warning";
    lines.push(`${mark}  ${finding.file}: ${finding.title} - ${finding.message}`);
  }
  lines.push("");
  lines.push(`${errors.length} error${errors.length === 1 ? "" : "s"}, ${warnings.length} warning${warnings.length === 1 ? "" : "s"}.`);
  return { ok: !failed, exitCode: failed ? 1 : 0, output: lines.join("\n") };
}
