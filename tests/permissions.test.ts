import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  CAPABILITY_INSTALL_SCRIPT,
  addPackageResult,
  isGranted,
  listPackagesResult,
  loadPermissions,
  packagesPermissionsResult,
} from "@nova/cli";

let dir = "";
let pkgDir = "";

function tmpProject(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nova-permissions-"));
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "nova.project.json"),
    JSON.stringify({ name: "Perms", version: "0.1.0", schemaVersion: 1, entry: "src/index.nv" })
  );
  fs.writeFileSync(path.join(root, "src", "index.nv"), 'component App { render { view { text(content: "hi") } } }');
  return root;
}

/** A package that declares an install script and some capabilities. */
function tmpPackage(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nova-permpkg-"));
  fs.writeFileSync(
    path.join(root, "package.json"),
    JSON.stringify({
      name: "@nova/demo",
      version: "1.2.3",
      main: "index.js",
      scripts: { postinstall: "node -e \"process.exit(0)\"" },
    })
  );
  fs.writeFileSync(path.join(root, "index.js"), "module.exports={};");
  fs.writeFileSync(
    path.join(root, "nova.plugin.json"),
    JSON.stringify({ capabilities: { fs: ["./src"], network: ["api.example.com"] } })
  );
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

describe("EXT-01 Phase 2: the permission store", () => {
  it("is empty for a project without permissions", () => {
    const store = loadPermissions(dir);
    expect(store.grants).toEqual([]);
    expect(store.problems).toEqual([]);
    expect(isGranted(store, "@nova/demo", CAPABILITY_INSTALL_SCRIPT)).toBe(false);
  });

  it("reads the grants from nova.toml", () => {
    fs.writeFileSync(
      path.join(dir, "nova.toml"),
      [
        "[[permissions]]",
        'package = "@nova/demo"',
        'capability = "install-script"',
        'reason = "the package compiles its native renderer"',
        'expires = "2030-01-01"',
        "",
      ].join("\n")
    );

    const store = loadPermissions(dir);
    expect(store.problems).toEqual([]);
    expect(store.grants.length).toBe(1);
    expect(store.grants[0].package).toBe("@nova/demo");
    expect(store.grants[0].capability).toBe(CAPABILITY_INSTALL_SCRIPT);
    expect(isGranted(store, "@nova/demo", CAPABILITY_INSTALL_SCRIPT)).toBe(true);
  });

  it("does not apply a grant without a reason", () => {
    // DEP-2: a finding (or a grant) without a documented reason is not a
    // decision.
    fs.writeFileSync(
      path.join(dir, "nova.toml"),
      ["[[permissions]]", 'package = "@nova/demo"', 'capability = "install-script"', ""].join("\n")
    );

    const store = loadPermissions(dir);
    expect(store.grants.length).toBe(0);
    expect(store.problems.length).toBe(1);
    expect(isGranted(store, "@nova/demo", CAPABILITY_INSTALL_SCRIPT)).toBe(false);
  });

  it("does not apply an expired grant", () => {
    fs.writeFileSync(
      path.join(dir, "nova.toml"),
      [
        "[[permissions]]",
        'package = "@nova/demo"',
        'capability = "install-script"',
        'reason = "it needed the script once"',
        'expires = "2020-01-01"',
        "",
      ].join("\n")
    );

    const store = loadPermissions(dir);
    expect(store.grants.length).toBe(1);
    expect(isGranted(store, "@nova/demo", CAPABILITY_INSTALL_SCRIPT)).toBe(false);
  });

  it("reports a malformed configuration instead of throwing", () => {
    fs.writeFileSync(path.join(dir, "nova.toml"), "permissions = 1\n");
    const store = loadPermissions(dir);
    expect(store.problems.length).toBe(1);
    expect(store.grants).toEqual([]);
  });
});

describe("EXT-01 Phase 2: the install script", () => {
  it("does not run the script and says so", () => {
    // The proof that the fail-closed default works: a package whose
    // postinstall script would do something observable, installed into a
    // project that *allowlists* the build script (the way a project
    // allowlists sharp for its own dependencies). The approval to run
    // something is Nova's, not the package manager's.
    const marker = path.join(pkgDir, "SCRIPT_RAN");
    fs.writeFileSync(
      path.join(pkgDir, "package.json"),
      JSON.stringify({
        name: "@nova/demo",
        version: "1.2.3",
        main: "index.js",
        scripts: {
          postinstall: `node -e "require('fs').writeFileSync('SCRIPT_RAN','ran')"`,
        },
      })
    );
    fs.writeFileSync(
      path.join(dir, "pnpm-workspace.yaml"),
      "packages:\n  - '.'\nallowBuilds:\n  '@nova/demo': true\n"
    );

    const spec = `file:${pkgDir.split(path.sep).join("/")}`;
    const result = addPackageResult(dir, { name: spec });
    expect(result.exitCode).toBe(0);

    // The script did not run ...
    expect(fs.existsSync(path.join(dir, "node_modules", "@nova", "demo", "SCRIPT_RAN"))).toBe(false);
    // ... and the user is told about it.
    expect(result.output).toContain("Install script: NOT run");
    expect(result.output).toContain(CAPABILITY_INSTALL_SCRIPT);

    // The list shows the state.
    const listed = listPackagesResult(dir);
    expect(listed.output).toContain("install script did NOT run");
  }, 60000);

  it("runs the script when the project granted it", () => {
    // The script writes a file next to itself, so the marker shows up in the
    // *installed* copy of the package.
    fs.writeFileSync(
      path.join(pkgDir, "package.json"),
      JSON.stringify({
        name: "@nova/demo",
        version: "1.2.3",
        main: "index.js",
        scripts: { postinstall: `node -e "require('fs').writeFileSync('SCRIPT_RAN','ran')"` },
      })
    );
    fs.writeFileSync(
      path.join(dir, "nova.toml"),
      [
        "[[permissions]]",
        'package = "@nova/demo"',
        'capability = "install-script"',
        'reason = "the package needs its build step"',
        "",
      ].join("\n")
    );

    const spec = `file:${pkgDir.split(path.sep).join("/")}`;
    const result = addPackageResult(dir, { name: spec });
    expect(result.exitCode).toBe(0);

    // The approved script ran.
    const installed = path.join(dir, "node_modules", "@nova", "demo");
    expect(fs.existsSync(path.join(installed, "SCRIPT_RAN"))).toBe(true);
    expect(result.output).toContain("Install script: ran");
  }, 60000);
});

describe("EXT-01 Phase 2: the permissions report", () => {
  it("shows what a package asks for and what is granted", () => {
    const spec = `file:${pkgDir.split(path.sep).join("/")}`;
    addPackageResult(dir, { name: spec });

    const report = packagesPermissionsResult(dir);
    expect(report.exitCode).toBe(0);
    expect(report.output).toContain("@nova/demo");
    expect(report.output).toContain("install script");
    expect(report.output).toContain("DENIED - the script did not run");
    expect(report.output).toContain("filesystem ./src");
    expect(report.output).toContain("denied");
    expect(report.output).toContain("Nothing is granted by default");
  }, 60000);
});
