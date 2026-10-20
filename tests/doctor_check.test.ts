import * as fs from "node:fs";
import * as path from "node:path";
import { describe, it, expect, afterEach } from "vitest";
import {
  checkProjectResult,
  doctorProject,
  watchProject,
  computeExitCode,
} from "@nova/cli";
import type { CheckResult } from "@nova/cli";

const createdDirs: string[] = [];
const activeWatchers: { stop: () => void }[] = [];

function tmpDir(prefix: string): string {
  const dir = path.join(
    process.cwd(),
    `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`
  );
  fs.mkdirSync(dir, { recursive: true });
  createdDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const watcher of activeWatchers.splice(0)) {
    try {
      watcher.stop();
    } catch {
      // ignore
    }
  }
  for (const dir of createdDirs.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

function makeProject(source: string): { projectDir: string; file: string } {
  const projectDir = tmpDir("doctor");
  fs.mkdirSync(path.join(projectDir, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(projectDir, "nova.project.json"),
    JSON.stringify({ name: "Doc", version: "0.1.0", schemaVersion: 1, entry: "src/App.nv" }),
    "utf-8"
  );
  const file = path.join(projectDir, "src", "App.nv");
  fs.writeFileSync(file, source, "utf-8");
  return { projectDir, file };
}

const CLEAN_SOURCE = `component App {
  render {
    view(class: "app") {
      text(content: "Hello")
    }
  }
}
`;

describe("doctorProject", () => {
  it("passes on a valid project", () => {
    const { projectDir } = makeProject(CLEAN_SOURCE);
    const result = doctorProject(projectDir);
    expect(result.exitCode).toBe(0);
    expect(result.ok).toBe(true);
    expect(result.output).toContain("Nova doctor");

    const ids = result.checks.map((c) => c.id);
    expect(ids).toEqual(
      expect.arrayContaining(["node-version", "project-permissions", "manifest", "entry-file", "cache-dir", "diagnostics"])
    );
    expect(result.checks.find((c) => c.id === "node-version")!.status).toBe("ok");
    expect(result.checks.find((c) => c.id === "manifest")!.status).toBe("ok");
  });

  it("fails when the manifest is missing", () => {
    const projectDir = tmpDir("doctor-bare");
    const result = doctorProject(projectDir);
    expect(result.ok).toBe(false);
    expect(result.exitCode).toBe(1);
    const manifest = result.checks.find((c) => c.id === "manifest")!;
    expect(manifest.status).toBe("fail");
    expect(manifest.hint).toContain("nova init");
  });

  it("fails on a malformed manifest", () => {
    const projectDir = tmpDir("doctor-bad");
    fs.writeFileSync(path.join(projectDir, "nova.project.json"), "{ not json", "utf-8");
    const result = doctorProject(projectDir);
    expect(result.ok).toBe(false);
    expect(result.checks.find((c) => c.id === "manifest")!.detail).toContain("malformed");
  });

  it("emits versioned JSON", () => {
    const { projectDir } = makeProject(CLEAN_SOURCE);
    const result = doctorProject(projectDir, { json: true });
    const parsed = JSON.parse(result.output);
    expect(parsed.schemaVersion).toBe(1);
    expect(parsed.ok).toBe(true);
    expect(Array.isArray(parsed.checks)).toBe(true);
  });
});

describe("checkProjectResult", () => {
  it("returns exit 0 and clean output for a valid project", () => {
    const { projectDir } = makeProject(CLEAN_SOURCE);
    const result = checkProjectResult(projectDir);
    expect(result.exitCode).toBe(0);
    expect(result.errors).toBe(0);
    expect(result.output).toContain("clean");
  });

  it("returns exit 1 with errors for a broken project", () => {
    const { projectDir } = makeProject('component App { render { text(content: "oops) } } }');
    const result = checkProjectResult(projectDir);
    expect(result.exitCode).toBe(1);
    expect(result.errors).toBeGreaterThanOrEqual(1);
    expect(result.output).toContain("NOVA-LANG-1003");
  });

  it("quiet output only lists errors", () => {
    const { projectDir } = makeProject('component App { render { text(content: "oops) } } }');
    const result = checkProjectResult(projectDir, { quiet: true });
    expect(result.exitCode).toBe(1);
    expect(result.output).not.toContain("[HINT]");
  });
});

describe("computeExitCode policy", () => {
  const counts = { errors: 0, warnings: 2, info: 0, hints: 0, total: 2 };

  it("passes by default", () => {
    expect(computeExitCode(counts, {})).toBe(0);
  });
  it("fails under strict when warnings exist", () => {
    expect(computeExitCode(counts, { strict: true })).toBe(1);
  });
  it("fails when warnings exceed maxWarnings", () => {
    expect(computeExitCode(counts, { maxWarnings: 1 })).toBe(1);
    expect(computeExitCode(counts, { maxWarnings: 2 })).toBe(0);
  });
  it("always fails on errors", () => {
    expect(computeExitCode({ ...counts, errors: 1 }, {})).toBe(1);
  });
});

describe("watchProject", () => {
  it("re-checks after a file change", async () => {
    const { projectDir, file } = makeProject(CLEAN_SOURCE);
    const results: CheckResult[] = [];
    let resolveSecond: ((r: CheckResult) => void) | undefined;
    const second = new Promise<CheckResult>((resolve) => {
      resolveSecond = resolve;
    });

    const watcher = watchProject(projectDir, {}, (r) => {
      results.push(r);
      if (r.errors > 0 && resolveSecond) {
        resolveSecond(r);
        resolveSecond = undefined;
      }
    });
    activeWatchers.push(watcher);

    // The watcher arms its watches asynchronously; a change made before it is
    // ready would fall into its baseline and never be reported.
    await watcher.ready;
    await new Promise((r) => setTimeout(r, 0));

    expect(watcher.lastResult.exitCode).toBe(0);

    fs.writeFileSync(file, 'component App { render { text(content: "oops) } } }', "utf-8");

    const changed = await Promise.race([
      second,
      new Promise<CheckResult>((_, reject) =>
        setTimeout(() => reject(new Error("watch timed out")), 5000)
      ),
    ]);
    expect(changed.errors).toBeGreaterThanOrEqual(1);
    expect(results.length).toBeGreaterThanOrEqual(2);
  });
});
