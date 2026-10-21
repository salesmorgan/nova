/**
 * GAP-EXT-01 (a) — the package manager.
 *
 * `nova add @scope/pkg` installs a package into the project and records it in
 * the project manifest. Like the deploy adapters, the install is **planned**
 * as the commands of the package manager rather than implemented here: the
 * registry protocol, the lockfile and the integrity hashes come from the tool
 * that already speaks them.
 *
 * **Install scripts never run.** PERM-2 of the security baseline says Nova
 * must not automatically run untrusted install scripts, so every install goes
 * with `--ignore-scripts`. A package that needs a script is a decision for
 * the user, not for the installer.
 *
 * Nothing from a package is *executed* here: this slice only installs. The
 * capability model (what a package may do, and the approval for it) is the
 * next slice.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { DiagnosticCodes } from "@nova/diagnostics";
import type { Diagnostic } from "@nova/diagnostics";

/** The manifest of a Nova project. */
export const MANIFEST_FILE = "nova.project.json";

/** One command of an installation plan. */
export interface PackageCommand {
  command: string;
  args: string[];
  cwd: string;
}

/** A package of a project. */
export interface ProjectPackage {
  name: string;
  /** The version spec that was asked for. */
  spec: string;
  /** The version that is actually installed, if it is installed. */
  installed?: string;
  /** Whether the package is installed. */
  installed_: boolean;
}

/** The package manager to drive. */
function pnpmCommand(): { command: string; prefixArgs: string[] } {
  const candidates: string[] = [];
  const execPath = process.env.npm_execpath;
  if (execPath && /pnpm/i.test(execPath)) candidates.push(execPath);
  if (process.platform === "win32") {
    const appData = process.env.APPDATA;
    if (appData) {
      const bin = path.join(appData, "npm", "node_modules", "pnpm", "bin");
      candidates.push(path.join(bin, "pnpm.cjs"), path.join(bin, "pnpm.mjs"));
    }
  }
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return { command: process.execPath, prefixArgs: [candidate] };
    }
  }
  return { command: "pnpm", prefixArgs: [] };
}

/**
 * The plan for installing a package.
 *
 * `--ignore-scripts` is not optional: a package's install script is
 * arbitrary code, and PERM-2 forbids running it automatically.
 *
 * `--config.ignore-workspace=true` is not optional either: without it, an
 * install in a directory that happens to sit inside a pnpm workspace is
 * applied to the **workspace root** - the project's own manifest would
 * record a package that is not installed in the project, and the root would
 * be modified behind the user's back.
 */
export function planPackageInstall(
  projectDir: string,
  name: string,
  spec?: string,
  options: { dev?: boolean } = {}
): PackageCommand {
  const pnpm = pnpmCommand();
  const target = spec ? `${name}@${spec}` : name;
  const args = [
    "add",
    target,
    "--ignore-scripts",
    "--config.ignore-workspace=true",
    options.dev === true ? "--save-dev" : "--save-prod",
  ];
  return { command: pnpm.command, args: [...pnpm.prefixArgs, ...args], cwd: projectDir };
}

/** The plan for removing a package. */
export function planPackageRemove(projectDir: string, name: string): PackageCommand {
  const pnpm = pnpmCommand();
  return {
    command: pnpm.command,
    // `pnpm remove` does not know `--ignore-scripts`; the config form is the
    // way to say the same thing.
    args: [
      ...pnpm.prefixArgs,
      "remove",
      name,
      "--config.ignore-scripts=true",
      "--config.ignore-workspace=true",
    ],
    cwd: projectDir,
  };
}

/** Run an installation plan. */
export function runPackageCommand(command: PackageCommand): { output: string } {
  const output = execFileSync(command.command, command.args, {
    cwd: command.cwd,
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 10 * 60 * 1000,
  });
  return { output };
}

/**
 * Make sure the project has a `package.json`.
 *
 * Without one, the package manager walks up the directory tree looking for a
 * manifest - and finds the **workspace root** of whatever workspace the
 * project happens to sit in. The dependency would then be installed into that
 * root, and the project would record a package it does not have.
 */
export function ensureProjectPackageJson(projectDir: string): void {
  const file = path.join(path.resolve(projectDir), "package.json");
  if (fs.existsSync(file)) return;
  const manifest = readManifest(projectDir);
  const name = typeof manifest.name === "string" && manifest.name.length > 0 ? manifest.name : "nova-app";
  fs.writeFileSync(
    file,
    `${JSON.stringify({ name, version: "0.1.0", private: true }, null, 2)}\n`,
    "utf-8"
  );
}

/** The name of a package spec: "@scope/pkg@^1.0.0" -> "@scope/pkg" + "^1.0.0". */
export function parsePackageSpec(input: string): { name: string; spec?: string } {
  // A leading "@" is a scope, so the version separator is the *last* "@".
  const at = input.lastIndexOf("@");
  if (at > 0) {
    return { name: input.slice(0, at), spec: input.slice(at + 1) };
  }
  return { name: input };
}

/** The dependencies the project's package.json declares. */
export function readProjectDependencies(projectDir: string): Record<string, string> {
  const file = path.join(path.resolve(projectDir), "package.json");
  if (!fs.existsSync(file)) return {};
  try {
    const json = JSON.parse(fs.readFileSync(file, "utf-8"));
    const result: Record<string, string> = {};
    for (const field of ["dependencies", "devDependencies", "optionalDependencies"]) {
      const block = json?.[field];
      if (!block || typeof block !== "object") continue;
      for (const [name, spec] of Object.entries(block)) {
        if (typeof spec === "string") result[name] = spec;
      }
    }
    return result;
  } catch {
    return {};
  }
}

/** The manifest of the project, as a raw object. */
export function readManifest(projectDir: string): Record<string, unknown> {
  const file = path.join(path.resolve(projectDir), MANIFEST_FILE);
  if (!fs.existsSync(file)) return {};
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf-8"));
    return raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** Write the manifest back, keeping its formatting. */
export function writeManifest(projectDir: string, manifest: Record<string, unknown>): void {
  const file = path.join(path.resolve(projectDir), MANIFEST_FILE);
  fs.writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`, "utf-8");
}

/** The packages a project depends on. */
export function readProjectPackages(projectDir: string): ProjectPackage[] {
  const manifest = readManifest(projectDir);
  const packages = manifest.packages;
  if (!packages || typeof packages !== "object") return [];
  const result: ProjectPackage[] = [];
  for (const [name, spec] of Object.entries(packages as Record<string, unknown>)) {
    if (typeof spec !== "string") continue;
    const installed = readInstalledVersion(projectDir, name);
    result.push({
      name,
      spec,
      installed,
      installed_: installed !== undefined,
    });
  }
  return result.sort((a, b) => a.name.localeCompare(b.name));
}

/** The version of a package that is installed in the project. */
export function readInstalledVersion(projectDir: string, name: string): string | undefined {
  const manifest = path.join(path.resolve(projectDir), "node_modules", ...name.split("/"), "package.json");
  if (!fs.existsSync(manifest)) return undefined;
  try {
    const json = JSON.parse(fs.readFileSync(manifest, "utf-8"));
    return typeof json.version === "string" ? json.version : undefined;
  } catch {
    return undefined;
  }
}

/** A diagnostic for a package that could not be resolved or installed. */
export function packageResolutionDiagnostic(
  name: string,
  detail: string,
  operation: "install" | "remove" = "install"
): Diagnostic {
  const verb = operation === "remove" ? "removed" : "installed";
  return {
    id: `diag-ext-resolution-${name}`,
    code: DiagnosticCodes.EXT_RESOLUTION_FAILED,
    severity: "error",
    impact: "blocking",
    recovery: "needs-user-action",
    origin: "nova-cli",
    title: operation === "remove" ? "Package could not be removed" : "Package could not be resolved",
    message: `The package '${name}' could not be ${verb}: ${detail}`,
    fingerprint: `fp:${DiagnosticCodes.EXT_RESOLUTION_FAILED}:${name}`,
    projectRevision: 0,
    primary: { uri: MANIFEST_FILE, start: 0, end: 0 },
  };
}
