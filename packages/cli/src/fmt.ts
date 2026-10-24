import * as fs from "node:fs";
import * as path from "node:path";
import { Tokenizer, Parser, printNovaComponent } from "@nova/language";
import { listNovaFilesCached } from "@nova/web-engine";

/**
 * The formatter (F-09): `nova fmt` re-serializes every parseable .nv source
 * with the canonical printer. Unparseable files are reported and left
 * untouched, so formatting can never destroy broken-but-recoverable source.
 */

export const MAX_FORMAT_FILES = 2000;

export interface FormatResult {
  exitCode: number;
  /** Files whose canonical form differs from their source (already written unless `check`). */
  changedFiles: string[];
  unchangedCount: number;
  checkedCount: number;
  /** Files that could not be parsed or written; the description is human-readable. */
  writeErrors: string[];
}

export interface FormatOptions {
  /** Dry-run: report what would change without writing. */
  check?: boolean;
}

export function listFormatTargetFiles(projectDir: string): string[] {
  // The cached walker skips node_modules/dist/.git and pins every result
  // inside the project directory; dot directories (.nova) are filtered here.
  const all = listNovaFilesCached(projectDir);
  return all
    .filter((file: string) => {
      const relative = path.relative(path.resolve(projectDir), path.resolve(file));
      if (relative.startsWith("..") || path.isAbsolute(relative)) return false;
      return !relative.split(path.sep).some((segment) => segment.startsWith("."));
    })
    .slice(0, MAX_FORMAT_FILES)
    .sort();
}

export function formatProjectFiles(projectDir: string, options: FormatOptions = {}): FormatResult {
  const root = path.resolve(projectDir);
  const files = listFormatTargetFiles(root);
  const check = options.check === true;

  const changedFiles: string[] = [];
  const writeErrors: string[] = [];
  let unchangedCount = 0;

  for (const file of files) {
    const relative = path.relative(root, file).split(path.sep).join("/");
    if (relative.startsWith("..") || relative === "") {
      writeErrors.push(`Refusing to format a source outside the project: ${file}`);
      continue;
    }
    let source: string;
    try {
      source = fs.readFileSync(file, "utf-8");
    } catch (err: any) {
      writeErrors.push(`${relative}: ${err?.message || String(err)}`);
      continue;
    }

    let formatted: string;
    try {
      const parsed = new Parser(new Tokenizer(source).tokenize(), relative, 1, 1).parse();
      const parseErrors = parsed.diagnostics.filter((d) => d.severity === "error");
      if (parseErrors.length > 0 || parsed.root === undefined || !parsed.componentName) {
        const first = parseErrors[0];
        writeErrors.push(
          `${relative}: ${first ? `${first.code} ${first.title} - ${first.message}` : "no component declaration to format"}`
        );
        continue;
      }
      formatted = printNovaComponent(parsed.componentName, parsed.root, {
        props: parsed.props,
        state: parsed.state,
      });
    } catch (err: any) {
      writeErrors.push(`${relative}: ${err?.message || String(err)}`);
      continue;
    }

    if (formatted === source) {
      unchangedCount++;
      continue;
    }
    if (!check) {
      try {
        fs.writeFileSync(file, formatted, "utf-8");
      } catch (err: any) {
        writeErrors.push(`${relative}: ${err?.message || String(err)}`);
        continue;
      }
    }
    changedFiles.push(relative);
  }

  let exitCode = 0;
  if (writeErrors.length > 0) exitCode = 1;
  if (check && changedFiles.length > 0) exitCode = 1;

  return { exitCode, changedFiles, unchangedCount, checkedCount: files.length, writeErrors };
}

/** Human-readable summary printed by `nova fmt`. */
export function formatResultOutput(result: FormatResult, check: boolean): string {
  const lines: string[] = [];
  if (check) {
    lines.push(
      result.changedFiles.length > 0
        ? `--check: ${result.changedFiles.length} of ${result.checkedCount} file(s) would change:`
        : `--check: ${result.checkedCount} file(s) already formatted, no changes needed.`
    );
    for (const file of result.changedFiles) lines.push(`  ${file}`);
  } else {
    lines.push(`Formatted ${result.checkedCount} file(s) (${result.changedFiles.length} written, ${result.unchangedCount} unchanged).`);
  }
  for (const error of result.writeErrors) lines.push(`error  ${error}`);
  return lines.join("\n");
}
