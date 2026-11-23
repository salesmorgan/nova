import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import {
  checkProjectResult,
  doctorProject,
  buildProjectResult,
  exportProjectResult,
  initProjectResult,
  assetsProject,
  fixProject,
  devProject,
} from "@nova/cli";

const CLI = path.resolve("packages/cli/dist/bin.js");
const cliAvailable = fs.existsSync(CLI);

function tmpDir(prefix: string): string {
  const dir = path.join(
    process.cwd(),
    `tmp-cli-fix-${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
  );
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function makeProject(dir: string, source?: string): void {
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "nova.project.json"),
    JSON.stringify({ name: "Fix", version: "0.1.0", schemaVersion: 1, entry: "src/index.nv" })
  );
  fs.writeFileSync(
    path.join(dir, "src", "index.nv"),
    source ?? 'component App { render { view { text(content: "hi") } } }'
  );
}

function runCli(args: string[], cwd: string): { status: number; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync(process.execPath, [CLI, ...args], {
      cwd,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { status: 0, stdout, stderr: "" };
  } catch (err) {
    const e = err as { status?: number; stdout?: string; stderr?: string };
    return { status: e.status ?? 1, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
  }
}

describe("cli fixes: the documented exit-code policy", () => {
  let dir = "";
  beforeEach(() => {
    dir = tmpDir("exit");
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("treats a missing manifest as a configuration error (exit 2)", () => {
    const result = checkProjectResult(dir);
    expect(result.exitCode).toBe(2);
  });

  it("treats a malformed manifest as a configuration error (exit 2)", () => {
    fs.writeFileSync(path.join(dir, "nova.project.json"), "{not json");
    const result = checkProjectResult(dir);
    expect(result.exitCode).toBe(2);
  });

  it("reports project findings as exit 1", () => {
    makeProject(dir, 'component App { render { view { text(content: "oops) } } } }');
    const result = checkProjectResult(dir);
    expect(result.exitCode).toBe(1);
  });

  it("lists warnings in the check output instead of hiding them", () => {
    makeProject(dir, 'component App { render { button() } }');
    const result = checkProjectResult(dir);
    expect(result.output).toContain("NOVA-LANG-2006");
    expect(result.output).not.toContain("Project is clean!");
  });

  it("fails doctor when the project has blocking errors", () => {
    makeProject(dir, 'component App { render { view { text(content: "oops) } } } }');
    const result = doctorProject(dir);
    expect(result.exitCode).toBe(1);
  });

  it("reports an internal build failure as exit 3", () => {
    makeProject(dir);
    // A directory where the output file must go makes the rename fail.
    fs.mkdirSync(path.join(dir, "dist", "index.html"), { recursive: true });
    const result = buildProjectResult(dir);
    expect(result.exitCode).toBe(3);
  });

  it("reports an internal export failure as exit 3", () => {
    makeProject(dir);
    fs.mkdirSync(path.join(dir, "dist", "index.html"), { recursive: true });
    const result = exportProjectResult(dir);
    expect(result.exitCode).toBe(3);
  });

  it("reports an init failure as exit 2 (invocation error)", () => {
    fs.mkdirSync(path.join(dir, "exists"));
    const result = initProjectResult(dir, "exists");
    expect(result.exitCode).toBe(2);
  });
});

describe("cli fixes: the assets command", () => {
  let dir = "";
  beforeEach(() => {
    dir = tmpDir("assets");
    makeProject(dir);
    fs.mkdirSync(path.join(dir, "assets"), { recursive: true });
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("refuses to remove a path outside the project with exit 2 (no crash)", () => {
    const result = assetsProject(dir, { subcommand: "remove", path: "../../outside.png" });
    expect(result.exitCode).toBe(2);
    expect(result.configError).toBeTruthy();
  });

  it("reports a missing import source as exit 2", () => {
    const result = assetsProject(dir, { subcommand: "import", files: ["definitely-missing.png"] });
    expect(result.exitCode).toBe(2);
  });

  it("keeps the JSON count consistent with the returned rows", () => {
    fs.writeFileSync(path.join(dir, "assets", "used.png"), "a");
    fs.writeFileSync(path.join(dir, "assets", "unused.png"), "b");
    fs.writeFileSync(
      path.join(dir, "src", "index.nv"),
      'component App { render { view { image(src: "assets/used.png") } } }'
    );
    const result = assetsProject(dir, { subcommand: "list", unused: true, json: true });
    const body = JSON.parse(result.output) as { count: number; total: number; assets: unknown[] };
    expect(body.count).toBe(body.assets.length);
    expect(body.total).toBe(2);
  });
});

describe("cli fixes: the fix command reports the remaining fixes", () => {
  it("does not list an already-applied fix as available", () => {
    const dir = tmpDir("fix");
    try {
      makeProject(
        dir,
        'component App {\n  render {\n    text(content: "a)\n    text(content: "b)\n  }\n}\n'
      );
      const result = fixProject(dir, { apply: true, maxFixes: 1 });
      expect(result.exitCode).toBe(0);
      expect(result.applied.length).toBe(1);
      const appliedIds = new Set(result.applied.map((a) => a.fixId));
      expect(result.available.some((a) => appliedIds.has(a.fixId))).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

const describeCli = cliAvailable ? describe : describe.skip;

describeCli("cli fixes: the built CLI honours the exit policy", () => {
  let dir = "";
  beforeEach(() => {
    dir = tmpDir("built");
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("exits 2 for a missing manifest", () => {
    const res = runCli(["check"], dir);
    expect(res.status).toBe(2);
  });

  it("exits 2 for an unknown command", () => {
    const res = runCli(["definitely-not-a-command"], dir);
    expect(res.status).toBe(2);
  });

  it("previews a plain folder with `nova dev` (any tech stack, no manifest)", async () => {
    fs.writeFileSync(path.join(dir, "index.html"), "<h1>PLAIN-DEV</h1>");
    const handle = await devProject(dir, 0);
    try {
      const res = await fetch(`http://127.0.0.1:${handle.port}/`);
      expect(res.status).toBe(200);
      expect(await res.text()).toContain("PLAIN-DEV");
    } finally {
      await handle.stop();
    }
  });

  it("exits 3 when the build output cannot be written", () => {
    makeProject(dir);
    fs.mkdirSync(path.join(dir, "dist", "index.html"), { recursive: true });
    const res = runCli(["build"], dir);
    expect(res.status).toBe(3);
  });

  it("exits 2 for `nova assets remove` outside the project", () => {
    makeProject(dir);
    const res = runCli(["assets", "remove", "../../outside.png"], dir);
    expect(res.status).toBe(2);
    expect(res.stderr).not.toContain("at Object");
  });

  it("prints the usage for help, --help and -h instead of reporting an unknown command", () => {
    for (const flag of ["help", "--help", "-h"]) {
      const res = runCli([flag], dir);
      expect(res.status, `'nova ${flag}' must exit 0`).toBe(0);
      expect(res.stdout, `'nova ${flag}' must print the usage`).toContain("Nova CLI");
      expect(res.stderr, `'nova ${flag}' must not report an unknown command`).not.toContain(
        "Unknown command"
      );
    }
  });

  it("prints the usage when no command is given", () => {
    const res = runCli([], dir);
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("Nova CLI");
  });
});
