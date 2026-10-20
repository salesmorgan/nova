import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  parseSuppressions,
  loadSuppressions,
  applySuppressions,
  isExpired,
  type Diagnostic,
} from "@nova/diagnostics";
import { checkProjectResult } from "@nova/cli";

function diag(code: string, severity: Diagnostic["severity"] = "error", uri = "src/index.nv"): Diagnostic {
  return {
    id: `d-${code}`,
    code,
    severity,
    impact: severity === "error" ? "blocking" : "advisory",
    recovery: "continue",
    origin: "test",
    title: "t",
    message: `m ${code}`,
    fingerprint: `fp:${code}`,
    projectRevision: 1,
    documentVersion: 1,
    primary: { uri, start: 0, end: 0 },
  };
}

describe("DIAG-06: nova.toml suppressions", () => {
  it("parses severity overrides and suppression entries", () => {
    const config = parseSuppressions(`
[diagnostics]
"NOVA-LANG-2006" = "off"
"NOVA-PERF-9002" = "warning"

[[suppressions]]
code = "NOVA-LANG-1002"
path = "src/legacy.nv"
reason = "legacy screen"
expires = "2026-12-31"
`);
    expect(config.severities["NOVA-LANG-2006"]).toBe("off");
    expect(config.severities["NOVA-PERF-9002"]).toBe("warning");
    expect(config.suppressions.length).toBe(1);
    expect(config.suppressions[0].code).toBe("NOVA-LANG-1002");
    expect(config.suppressions[0].expires).toBe("2026-12-31");
    expect(config.problems).toEqual([]);
  });

  it("reports a malformed config instead of throwing", () => {
    const config = parseSuppressions("this is not = = toml");
    expect(config.problems.length).toBeGreaterThan(0);
  });

  it("reports an invalid severity", () => {
    const config = parseSuppressions('[diagnostics]\n"NOVA-LANG-2006" = "loud"');
    expect(config.problems.length).toBeGreaterThan(0);
  });

  it("silences a code with an 'off' severity", () => {
    const config = parseSuppressions('[diagnostics]\n"NOVA-LANG-2006" = "off"');
    const result = applySuppressions([diag("NOVA-LANG-2006", "warning")], config);
    expect(result.diagnostics).toEqual([]);
    expect(result.silenced).toContain("NOVA-LANG-2006");
  });

  it("downgrades a code with a severity override", () => {
    const config = parseSuppressions('[diagnostics]\n"NOVA-PERF-9002" = "info"');
    const result = applySuppressions([diag("NOVA-PERF-9002", "warning")], config);
    expect(result.diagnostics.length).toBe(1);
    expect(result.diagnostics[0].severity).toBe("info");
    expect(result.downgraded).toContain("NOVA-PERF-9002");
  });

  it("silences a code with a matching suppression entry", () => {
    const config = parseSuppressions('[[suppressions]]\ncode = "NOVA-LANG-1002"');
    const result = applySuppressions([diag("NOVA-LANG-1002")], config);
    expect(result.diagnostics).toEqual([]);
    expect(result.silenced).toContain("NOVA-LANG-1002");
  });

  it("only silences in the configured path", () => {
    const config = parseSuppressions('[[suppressions]]\ncode = "NOVA-LANG-1002"\npath = "src/legacy.nv"');
    const elsewhere = applySuppressions([diag("NOVA-LANG-1002", "error", "src/other.nv")], config);
    expect(elsewhere.diagnostics.length).toBe(1);
    const inside = applySuppressions([diag("NOVA-LANG-1002", "error", "src/legacy.nv")], config);
    expect(inside.diagnostics).toEqual([]);
  });

  it("resurfaces an expired suppression and reports it", () => {
    const config = parseSuppressions(
      '[[suppressions]]\ncode = "NOVA-LANG-1002"\nexpires = "2020-01-01"'
    );
    const result = applySuppressions([diag("NOVA-LANG-1002")], config, {
      now: Date.parse("2026-01-01"),
    });
    expect(result.expired).toContain("NOVA-LANG-1002");
    // The original diagnostic is back, plus an expiry notice.
    expect(result.diagnostics.length).toBe(2);
    expect(result.diagnostics.some((d) => d.code === "NOVA-LANG-1002")).toBe(true);
    expect(result.diagnostics.some((d) => d.code === "NOVA-PROJ-3005")).toBe(true);
  });

  it("never silences fatal security / integrity codes", () => {
    const config = parseSuppressions(
      '[diagnostics]\n"NOVA-SYS-9902" = "off"\n\n[[suppressions]]\ncode = "NOVA-SYS-9901"'
    );
    const result = applySuppressions(
      [diag("NOVA-SYS-9902"), diag("NOVA-SYS-9901")],
      config
    );
    expect(result.diagnostics.length).toBe(2);
    expect(result.rejected).toContain("NOVA-SYS-9902");
    expect(result.rejected).toContain("NOVA-SYS-9901");
  });

  it("reports codes that are not in the catalog", () => {
    const config = parseSuppressions('[diagnostics]\n"NOVA-NOPE-9999" = "off"');
    const result = applySuppressions([], config, { catalogCodes: new Set(["NOVA-LANG-1002"]) });
    expect(result.diagnostics).toEqual([]);
    expect(config.unknownCodes).toContain("NOVA-NOPE-9999");
  });

  it("detects expiry dates", () => {
    expect(isExpired("2020-01-01", Date.parse("2026-01-01"))).toBe(true);
    expect(isExpired("2030-01-01", Date.parse("2026-01-01"))).toBe(false);
    expect(isExpired(undefined, Date.parse("2026-01-01"))).toBe(false);
  });
});

describe("DIAG-06: the CLI applies nova.toml", () => {
  let dir = "";
  beforeEach(() => {
    dir = path.join(
      process.cwd(),
      `tmp-suppressions-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
    );
    fs.mkdirSync(path.join(dir, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "nova.project.json"),
      JSON.stringify({ name: "Supp", version: "0.1.0", schemaVersion: 1, entry: "src/index.nv" })
    );
    fs.writeFileSync(
      path.join(dir, "src", "index.nv"),
      'component App { render { view { text(content: "oops) } } } }'
    );
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("reports the diagnostic when no config is present", () => {
    const result = checkProjectResult(dir);
    expect(result.exitCode).toBe(1);
  });

  it("silences the diagnostic with nova.toml", () => {
    // The broken source produces two diagnostics (1003 unterminated string,
    // 1002 missing ')'); both have to be silenced for the check to pass.
    fs.writeFileSync(
      path.join(dir, "nova.toml"),
      '[diagnostics]\n"NOVA-LANG-1003" = "off"\n"NOVA-LANG-1002" = "off"'
    );
    const result = checkProjectResult(dir);
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain("Suppressed by nova.toml");
  });

  it("silences only the listed code and keeps the others", () => {
    fs.writeFileSync(path.join(dir, "nova.toml"), '[diagnostics]\n"NOVA-LANG-1003" = "off"');
    const result = checkProjectResult(dir);
    expect(result.exitCode).toBe(1);
    // The remaining diagnostic is still listed, the silenced one is not.
    expect(result.output).toContain("[ERROR] NOVA-LANG-1002");
    expect(result.output).not.toContain("[ERROR] NOVA-LANG-1003");
    // ...but it is reported as suppressed.
    expect(result.output).toContain("Suppressed by nova.toml: NOVA-LANG-1003");
  });

  it("loads the config from the project directory", () => {
    fs.writeFileSync(path.join(dir, "nova.toml"), '[diagnostics]\n"NOVA-LANG-1003" = "off"');
    const config = loadSuppressions(dir);
    expect(config.severities["NOVA-LANG-1003"]).toBe("off");
  });
});
