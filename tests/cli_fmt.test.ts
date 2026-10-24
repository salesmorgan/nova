import * as fs from "node:fs";
import * as path from "node:path";
import { describe, it, expect, afterEach } from "vitest";
import { formatProjectFiles, formatResultOutput } from "../packages/cli/src/fmt.js";
import { lintProjectFiles } from "../packages/cli/src/lint.js";

const createdDirs: string[] = [];

function tmpProject(): string {
  const dir = path.join(
    process.cwd(),
    `f09-fmt-${Date.now()}-${Math.random().toString(36).slice(2)}`
  );
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "nova.project.json"),
    JSON.stringify({ name: "FmtApp", version: "0.1.0", schemaVersion: 1 }),
    "utf-8"
  );
  createdDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of createdDirs.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

// Deliberately unformatted (extra spaces, collapsed lines) but valid: the
// parser accepts it and the canonical printer produces a different text.
const UNFORMATTED = [
  "",
  "component   App  (  size: \"m\" )    {",
  "state    count = 0",
  "render{view{",
  "text(content:   \"Hello\")",
  "}}}",
].join("\n");

describe("F-09 nova fmt", () => {
  it("formats a project and a second run changes nothing (idempotent)", () => {
    const dir = tmpProject();
    const file = path.join(dir, "src", "App.nv");
    fs.mkdirSync(path.dirname(file));
    fs.writeFileSync(file, UNFORMATTED, "utf-8");

    const first = formatProjectFiles(dir, {});
    expect(first.exitCode).toBe(0);
    expect(first.checkedCount).toBe(1);
    expect(first.changedFiles).toEqual(["src/App.nv"]);
    expect(first.writeErrors).toEqual([]);

    const after = fs.readFileSync(file, "utf-8");
    expect(after).toContain("component App(size: \"m\") {");
    expect(after).toContain("state count = 0");
    expect(after).toContain('text(content: "Hello")');

    const second = formatProjectFiles(dir, {});
    expect(second.exitCode).toBe(0);
    expect(second.changedFiles).toEqual([]);
    expect(second.unchangedCount).toBe(1);
    expect(fs.readFileSync(file, "utf-8")).toBe(after);
  });

  it("--check reports would-change files without writing them", () => {
    const dir = tmpProject();
    const file = path.join(dir, "src", "App.nv");
    fs.mkdirSync(path.dirname(file));
    fs.writeFileSync(file, UNFORMATTED, "utf-8");

    const result = formatProjectFiles(dir, { check: true });
    expect(result.exitCode).toBe(1);
    expect(result.changedFiles).toEqual(["src/App.nv"]);
    expect(fs.readFileSync(file, "utf-8")).toBe(UNFORMATTED);

    const output = formatResultOutput(result, true);
    expect(output).toContain("--check: 1 of 1 file(s) would change:");
    expect(output).toContain("src/App.nv");
  });

  it("leaves a parse-error file untouched and reports it as a write error", () => {
    const dir = tmpProject();
    fs.mkdirSync(path.join(dir, "src"));
    const broken = path.join(dir, "src", "Broken.nv");
    const brokenSource = `component Broken { render { view { text(content: "unterminated\n } } }`;
    fs.writeFileSync(broken, brokenSource, "utf-8");
    const good = path.join(dir, "src", "Good.nv");
    fs.writeFileSync(good, UNFORMATTED, "utf-8");

    const result = formatProjectFiles(dir, {});
    expect(result.checkedCount).toBe(2);
    expect(result.writeErrors).toHaveLength(1);
    expect(result.writeErrors[0]).toContain("src/Broken.nv");
    expect(result.writeErrors[0]).toContain("NOVA-LANG");
    expect(fs.readFileSync(broken, "utf-8")).toBe(brokenSource);
    expect(result.changedFiles).toEqual(["src/Good.nv"]);
    expect(result.exitCode).toBe(1);
  });
});

describe("F-09 nova lint", () => {
  it("reports parse errors as error findings", () => {
    const dir = tmpProject();
    const file = path.join(dir, "src", "Broken.nv");
    fs.mkdirSync(path.dirname(file));
    fs.writeFileSync(
      file,
      `component Broken { render { view { text(content: "unterminated\n } } }`,
      "utf-8"
    );

    const result = lintProjectFiles(dir);
    expect(result.exitCode).toBe(1);
    expect(result.errors.length).toBeGreaterThanOrEqual(1);
    expect(result.findings[0].file).toBe("src/Broken.nv");
    expect(result.output).toContain(`${result.errors.length} error(s)`);
  });

  it("reports a11y warnings and honors maxWarnings", () => {
    const dir = tmpProject();
    const file = path.join(dir, "src", "App.nv");
    fs.mkdirSync(path.dirname(file));
    fs.writeFileSync(file, `component App { render { button() {} } }`, "utf-8");

    const strict = lintProjectFiles(dir);
    expect(strict.errors).toHaveLength(0);
    expect(strict.warnings.length).toBeGreaterThanOrEqual(1);
    expect(strict.output).toContain("NOVA-LANG-2");

    const withinBudget = lintProjectFiles(dir, { maxWarnings: strict.warnings.length });
    expect(withinBudget.exitCode).toBe(0);
    const overBudget = lintProjectFiles(dir, { maxWarnings: strict.warnings.length - 1 });
    expect(overBudget.exitCode).toBe(1);
  });

  it("returns exit 2 for a config error (missing nova.project.json)", () => {
    const dir = path.join(process.cwd(), `f09-empty-${Date.now()}`);
    fs.mkdirSync(dir, { recursive: true });
    createdDirs.push(dir);
    const result = lintProjectFiles(dir);
    expect(result.exitCode).toBe(2);
    expect(result.output).toContain("No nova.project.json found");
  });
});
