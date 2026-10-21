import * as fs from "node:fs";
import * as path from "node:path";
import { describe, it, expect, afterEach } from "vitest";
import {
  DiagnosticCodes,
  DIAGNOSTIC_CATALOG,
  getDiagnosticCodeInfo,
  listDiagnosticCodes,
  resolveDiagnosticCode,
} from "@nova/diagnostics";
import {
  diagnosticsProject,
  explainDiagnosticCode,
  NOVA_VERSION,
} from "@nova/cli";

const createdDirs: string[] = [];

function makeProject(files: Record<string, string>): string {
  const dir = path.join(
    process.cwd(),
    `tmp-diag-${Date.now()}-${Math.random().toString(36).slice(2)}`
  );
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, "utf-8");
  }
  createdDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of createdDirs.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // best-effort cleanup
    }
  }
});

function manifest(extra: Record<string, unknown> = {}): string {
  return JSON.stringify(
    { name: "DiagTest", version: "0.1.0", schemaVersion: 1, entry: "src/index.nv", ...extra },
    null,
    2
  );
}

const CLEAN_COMPONENT = `component App {
  render {
    view(class: "app") {
      text(content: "Hello")
    }
  }
}
`;

const BROKEN_COMPONENT = `component App {
  render {
    text(content: "oops)
  }
}
`;

interface JsonDiagnostic {
  code: string;
  severity: string;
  uri?: string;
  range?: { start: { line: number; character: number } };
}

interface JsonReport {
  schemaVersion: number;
  tool: string;
  toolVersion: string;
  summary: { errors: number; warnings: number; info: number; hints: number; total: number };
  diagnostics: JsonDiagnostic[];
}

interface SarifResult {
  ruleId: string;
  ruleIndex: number;
  level: string;
  message: { text: string };
  locations?: Array<{
    physicalLocation: { artifactLocation: { uri: string }; region?: { startLine: number; startColumn: number } };
  }>;
}

interface SarifReport {
  $schema: string;
  version: string;
  runs: Array<{
    tool: { driver: { name: string; version: string; rules: Array<{ id: string }> } };
    invocations: Array<{ executionSuccessful: boolean }>;
    results: SarifResult[];
  }>;
}

describe("Nova diagnostic catalog", () => {
  it("covers every declared code exactly once", () => {
    const declared = Object.values(DiagnosticCodes);
    for (const code of declared) {
      expect(getDiagnosticCodeInfo(code), `missing catalog entry for ${code}`).toBeDefined();
    }
    expect(DIAGNOSTIC_CATALOG.length).toBe(declared.length);

    const codes = DIAGNOSTIC_CATALOG.map((info) => info.code);
    expect(new Set(codes).size).toBe(codes.length);

    for (const info of DIAGNOSTIC_CATALOG) {
      expect(info.title.length, `title missing for ${info.code}`).toBeGreaterThan(0);
      expect(info.summary.length, `summary missing for ${info.code}`).toBeGreaterThan(0);
      expect(info.remedy.length, `remedy missing for ${info.code}`).toBeGreaterThan(0);
    }
  });

  it("filters the catalog by area", () => {
    expect(listDiagnosticCodes().length).toBe(DIAGNOSTIC_CATALOG.length);
    expect(listDiagnosticCodes("lang").length).toBe(11);
    expect(listDiagnosticCodes("SYS").length).toBe(3);
    expect(listDiagnosticCodes("UNKNOWN").length).toBe(0);
  });

  it("resolves flexible code spellings", () => {
    expect(resolveDiagnosticCode("NOVA-LANG-2001")).toBe("NOVA-LANG-2001");
    expect(resolveDiagnosticCode("nova-lang-2001")).toBe("NOVA-LANG-2001");
    expect(resolveDiagnosticCode("LANG-2001")).toBe("NOVA-LANG-2001");
    expect(resolveDiagnosticCode("2001")).toBe("NOVA-LANG-2001");
    expect(resolveDiagnosticCode("LANG_UNKNOWN_NAME")).toBe("NOVA-LANG-2001");
    expect(resolveDiagnosticCode("  NOVA-PERF-9001  ")).toBe("NOVA-PERF-9001");
    expect(resolveDiagnosticCode("NOVA-NOPE-1234")).toBeUndefined();
    expect(resolveDiagnosticCode("")).toBeUndefined();
  });
});

describe("nova explain", () => {
  it("returns catalog details for a known code", () => {
    const result = explainDiagnosticCode("NOVA-LANG-2001");
    expect(result.exitCode).toBe(0);
    expect(result.info?.title).toBe("Unknown name");
    expect(result.output).toContain("NOVA-LANG-2001");
    expect(result.output).toContain("Recommended response");
    expect(result.output).toContain("research docs/nova_diagnostics_design.md");
  });

  it("accepts a constant key and a numeric shorthand", () => {
    expect(explainDiagnosticCode("LANG_UNKNOWN_NAME").exitCode).toBe(0);
    expect(explainDiagnosticCode("2001").output).toContain("NOVA-LANG-2001");
  });

  it("exits 2 for missing or unknown codes", () => {
    expect(explainDiagnosticCode(undefined).exitCode).toBe(2);
    const unknown = explainDiagnosticCode("NOVA-NOPE-9999");
    expect(unknown.exitCode).toBe(2);
    expect(unknown.output).toContain("Unknown diagnostic code");
  });

  it("lists the whole catalog with --list", () => {
    const result = explainDiagnosticCode("--list");
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain("NOVA-LANG-1001");
    expect(result.output).toContain("NOVA-SYS-9999");
  });
});

describe("nova diagnostics", () => {
  it("emits a versioned JSON report for a clean project (exit 0)", () => {
    const dir = makeProject({ "nova.project.json": manifest(), "src/index.nv": CLEAN_COMPONENT });
    const result = diagnosticsProject(dir, { format: "json" });
    expect(result.exitCode).toBe(0);

    const report = JSON.parse(result.output) as JsonReport;
    expect(report.schemaVersion).toBe(1);
    expect(report.tool).toBe("nova");
    expect(report.toolVersion).toBe(NOVA_VERSION);
    expect(report.summary.total).toBe(0);
    expect(report.summary.errors).toBe(0);
    expect(report.diagnostics).toEqual([]);
  });

  it("reports a syntax error with 1-based line/column and exits 1", () => {
    const dir = makeProject({ "nova.project.json": manifest(), "src/index.nv": BROKEN_COMPONENT });
    const result = diagnosticsProject(dir, { format: "json" });
    expect(result.exitCode).toBe(1);
    expect(result.counts.errors).toBeGreaterThan(0);

    const report = JSON.parse(result.output) as JsonReport;
    const diag = report.diagnostics.find((d) => d.uri === "src/index.nv");
    expect(diag, "expected a diagnostic for src/index.nv").toBeDefined();
    expect(diag!.code.startsWith("NOVA-")).toBe(true);
    expect(diag!.range?.start.line).toBeGreaterThanOrEqual(1);
    expect(diag!.range?.start.character).toBeGreaterThanOrEqual(1);
    for (const d of report.diagnostics) {
      if (d.uri !== undefined) {
        expect(path.isAbsolute(d.uri), `uri should be relative: ${d.uri}`).toBe(false);
      }
    }
  });

  it("emits SARIF 2.1.0 with mapped rules, levels and regions", () => {
    const dir = makeProject({ "nova.project.json": manifest(), "src/index.nv": BROKEN_COMPONENT });
    const result = diagnosticsProject(dir, { format: "sarif" });
    expect(result.exitCode).toBe(1);

    const sarif = JSON.parse(result.output) as SarifReport;
    expect(sarif.version).toBe("2.1.0");
    expect(sarif.$schema).toContain("sarif");
    expect(sarif.runs[0].tool.driver.name).toBe("Nova");
    expect(sarif.runs[0].tool.driver.version).toBe(NOVA_VERSION);
    expect(sarif.runs[0].results.length).toBe(result.diagnostics.length);
    expect(sarif.runs[0].tool.driver.rules.length).toBeGreaterThan(0);
    expect(sarif.runs[0].invocations[0].executionSuccessful).toBe(false);

    const withLocation = sarif.runs[0].results.find((r) => (r.locations?.length ?? 0) > 0);
    expect(withLocation, "expected at least one result with a location").toBeDefined();
    expect(withLocation!.level).toBe("error");
    expect(withLocation!.ruleId.startsWith("NOVA-")).toBe(true);

    const region = withLocation!.locations![0].physicalLocation.region;
    expect(region?.startLine).toBeGreaterThanOrEqual(1);
    expect(region?.startColumn).toBeGreaterThanOrEqual(1);

    const ruleIds = sarif.runs[0].tool.driver.rules.map((r) => r.id);
    for (const r of sarif.runs[0].results) {
      expect(ruleIds.includes(r.ruleId)).toBe(true);
      expect(r.ruleIndex).toBeGreaterThanOrEqual(0);
    }
  });

  it("renders plain text with a summary", () => {
    const dir = makeProject({ "nova.project.json": manifest(), "src/index.nv": BROKEN_COMPONENT });
    const result = diagnosticsProject(dir, { format: "text" });
    expect(result.output).toContain("Summary:");
    expect(result.output).toContain("error");
    expect(result.output).not.toContain("\u001b[");
  });

  it("fails on warnings only under --strict or --max-warnings", () => {
    const dir = makeProject({
      "nova.project.json": manifest({ extraField: true }),
      "src/index.nv": CLEAN_COMPONENT,
    });

    const base = diagnosticsProject(dir, { format: "json" });
    expect(base.counts.errors).toBe(0);
    expect(base.counts.warnings).toBeGreaterThan(0);
    expect(base.exitCode).toBe(0);

    expect(diagnosticsProject(dir, { format: "json", strict: true }).exitCode).toBe(1);
    expect(diagnosticsProject(dir, { format: "json", maxWarnings: 0 }).exitCode).toBe(1);
    expect(diagnosticsProject(dir, { format: "json", maxWarnings: 5 }).exitCode).toBe(0);
  });

  it("treats an unknown format as a configuration error (exit 2)", () => {
    const result = diagnosticsProject(process.cwd(), { format: "yaml" });
    expect(result.exitCode).toBe(2);
    expect(result.configError).toContain("Unknown format");
    expect(result.output).toBe("");
  });

  it("writes the report to a file with --out", () => {
    const dir = makeProject({ "nova.project.json": manifest(), "src/index.nv": CLEAN_COMPONENT });
    const outFile = path.join(dir, "reports", "nova.json");
    const result = diagnosticsProject(dir, { format: "json", out: outFile });
    expect(result.exitCode).toBe(0);
    expect(result.outputPath).toBe(outFile);
    expect(fs.existsSync(outFile)).toBe(true);

    const written = JSON.parse(fs.readFileSync(outFile, "utf-8")) as JsonReport;
    expect(written.schemaVersion).toBe(1);
  });
});
