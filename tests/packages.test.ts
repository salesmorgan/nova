import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  addPackageResult,
  listPackagesResult,
  parsePackageSpec,
  planPackageInstall,
  planPackageRemove,
  readProjectPackages,
  removePackageResult,
} from "@nova/cli";
import { validateProjectManifest } from "@nova/project-model";

let dir = "";
let pkgDir = "";

/**
 * The fixtures live outside the repository: a project *inside* a pnpm
 * workspace makes the package manager add it to the workspace lockfile, and
 * the test would dirty the repository.
 */
function tmpProject(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nova-packages-"));
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "nova.project.json"),
    JSON.stringify({ name: "Packages", version: "0.1.0", schemaVersion: 1, entry: "src/index.nv" })
  );
  fs.writeFileSync(
    path.join(root, "src", "index.nv"),
    'component App { render { view { text(content: "hi") } } }'
  );
  return root;
}

/** A local package, so the install needs no network. */
function tmpPackage(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nova-pkg-"));
  fs.writeFileSync(
    path.join(root, "package.json"),
    JSON.stringify({ name: "@nova/demo", version: "1.2.3", main: "index.js" })
  );
  fs.writeFileSync(path.join(root, "index.js"), "module.exports = {};\n");
  return root;
}

beforeEach(() => {
  dir = tmpProject();
  pkgDir = tmpPackage();
});

afterEach(() => {
  for (const target of [dir, pkgDir]) {
    if (target && fs.existsSync(target)) fs.rmSync(target, { recursive: true, force: true });
  }
});

describe("EXT-01: the install plan", () => {
  it("never runs an install script", () => {
    // PERM-2: Nova must not automatically run untrusted install scripts.
    const plan = planPackageInstall(dir, "left-pad");
    expect(plan.args).toContain("--ignore-scripts");
    expect(plan.args.join(" ")).toContain("left-pad");
    expect(plan.cwd).toBe(path.resolve(dir));
  });

  it("never installs into a surrounding pnpm workspace", () => {
    // Without this, an install in a directory that sits inside a pnpm
    // workspace is applied to the *workspace root*: the project would record
    // a package it does not have, and the root would change behind the
    // user's back.
    const plan = planPackageInstall(dir, "left-pad");
    expect(plan.args).toContain("--config.ignore-workspace=true");
    expect(planPackageRemove(dir, "left-pad").args).toContain("--config.ignore-workspace=true");
  });

  it("installs a development dependency as such", () => {
    const plan = planPackageInstall(dir, "left-pad", "^1.0.0", { dev: true });
    expect(plan.args).toContain("--save-dev");
    expect(plan.args.join(" ")).toContain("left-pad@^1.0.0");
  });

  it("removes a package without running scripts", () => {
    // `pnpm remove` does not know `--ignore-scripts`; the config form says
    // the same thing.
    const plan = planPackageRemove(dir, "left-pad");
    expect(plan.args.join(" ")).toContain("remove");
    expect(plan.args.join(" ")).toContain("--config.ignore-scripts=true");
    expect(plan.args).not.toContain("--ignore-scripts");
  });

  it("splits a spec into its name and version", () => {
    expect(parsePackageSpec("@scope/pkg@^1.2.0")).toEqual({ name: "@scope/pkg", spec: "^1.2.0" });
    expect(parsePackageSpec("left-pad")).toEqual({ name: "left-pad" });
    expect(parsePackageSpec("left-pad@1.0.0")).toEqual({ name: "left-pad", spec: "1.0.0" });
  });
});

describe("EXT-01: the manifest", () => {
  it("accepts the packages section", () => {
    const result = validateProjectManifest({
      name: "App",
      version: "0.1.0",
      schemaVersion: 1,
      entry: "src/index.nv",
      packages: { "@nova/charts": "^1.0.0" },
    });
    expect(result.valid).toBe(true);
    expect(result.manifest?.packages?.["@nova/charts"]).toBe("^1.0.0");
  });

  it("rejects a malformed packages section", () => {
    const result = validateProjectManifest({
      name: "App",
      version: "0.1.0",
      schemaVersion: 1,
      entry: "src/index.nv",
      packages: "@nova/charts",
    });
    expect(result.valid).toBe(false);
    expect(result.diagnostics.some((d) => d.code === "NOVA-PROJ-3004")).toBe(true);
  });

  it("rejects a package without a version", () => {
    const result = validateProjectManifest({
      name: "App",
      version: "0.1.0",
      schemaVersion: 1,
      entry: "src/index.nv",
      packages: { "@nova/charts": 42 },
    });
    expect(result.valid).toBe(false);
  });
});

describe("EXT-01: the packages of a project", () => {
  it("lists nothing for a project without packages", () => {
    const result = listPackagesResult(dir);
    expect(result.exitCode).toBe(0);
    expect(result.packages).toEqual([]);
    expect(result.output).toContain("(the project has no packages)");
  });

  it("installs a package, records it and lists it", () => {
    const spec = `file:${pkgDir.split(path.sep).join("/")}`;
    const added = addPackageResult(dir, { name: spec });
    expect(added.exitCode).toBe(0);
    expect(added.output).toContain("@nova/demo");

    // The manifest records the package under its name.
    const manifest = JSON.parse(
      fs.readFileSync(path.join(dir, "nova.project.json"), "utf-8")
    ) as any;
    expect(Object.keys(manifest.packages)).toEqual(["@nova/demo"]);

    // The list shows the installed version.
    const listed = listPackagesResult(dir);
    expect(listed.packages?.length).toBe(1);
    expect(listed.packages?.[0].name).toBe("@nova/demo");
    expect(listed.packages?.[0].installed).toBe("1.2.3");
  }, 60000);

  it("removes a package again", () => {
    const spec = `file:${pkgDir.split(path.sep).join("/")}`;
    addPackageResult(dir, { name: spec });

    const removed = removePackageResult(dir, { name: "@nova/demo" });
    expect(removed.exitCode).toBe(0);
    expect(readProjectPackages(dir)).toEqual([]);

    // Removing it twice is an invocation error.
    const again = removePackageResult(dir, { name: "@nova/demo" });
    expect(again.exitCode).toBe(2);
  }, 60000);

  it("reports a package that cannot be resolved as NOVA-EXT-8001", () => {
    const missing = path.join(path.dirname(dir), "does-not-exist-xyz");
    const result = addPackageResult(dir, { name: `file:${missing.split(path.sep).join("/")}` });

    expect(result.exitCode).toBe(1);
    expect(result.diagnostics?.[0].code).toBe("NOVA-EXT-8001");
    expect(result.diagnostics?.[0].severity).toBe("error");
  }, 60000);

  it("refuses to install without a project", () => {
    const result = addPackageResult(path.join(dir, "nope"), { name: "left-pad" });
    expect(result.exitCode).toBe(2);
  });
});
