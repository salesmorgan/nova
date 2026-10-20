import { describe, it, expect } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { listDiagnosticCodes, DiagnosticCodes } from "@nova/diagnostics";

/**
 * DIAG-07 guard: every catalogued code must be either
 *  - produced by a real subsystem (referenced through `DiagnosticCodes.X`), or
 *  - explicitly marked `status: "reserved"` in the catalog.
 *
 * This keeps the catalog honest: `nova explain` documents codes that either
 * exist in the product or are visibly waiting for their subsystem.
 */
function collectProducerSources(): string {
  const root = process.cwd();
  const files: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (
        entry.name === "node_modules" ||
        entry.name === "dist" ||
        entry.name === "tests" ||
        entry.name.startsWith(".")
      ) {
        continue;
      }
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".ts")) files.push(full);
    }
  };
  for (const pkg of [
    "packages/core",
    "packages/language",
    "packages/project-model",
    "packages/web-engine",
    "packages/media",
    "packages/assets",
    "packages/motion",
    "packages/cli",
    "packages/diagnostics",
  ]) {
    walk(path.join(root, pkg));
  }
  return files.map((f) => fs.readFileSync(f, "utf-8")).join("\n");
}

describe("DIAG-07: catalog coverage", () => {
  it("every catalog code is produced by a real producer or marked reserved", () => {
    const sources = collectProducerSources();
    const produced = new Set<string>();
    for (const match of sources.matchAll(/DiagnosticCodes\.([A-Z_0-9]+)/g)) {
      const code = (DiagnosticCodes as Record<string, string>)[match[1]];
      if (code) produced.add(code);
    }

    const uncovered: string[] = [];
    for (const info of listDiagnosticCodes()) {
      if (produced.has(info.code)) continue;
      if (info.status === "reserved") continue;
      uncovered.push(`${info.code} (${info.title})`);
    }
    expect(uncovered, `codes without a producer: ${uncovered.join(", ")}`).toEqual([]);
  });

  it("every code in the catalog can be explained", () => {
    for (const info of listDiagnosticCodes()) {
      expect(info.title.length).toBeGreaterThan(0);
      expect(info.summary.length).toBeGreaterThan(0);
      expect(info.remedy.length).toBeGreaterThan(0);
    }
  });
});
