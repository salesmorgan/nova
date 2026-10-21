/**
 * GAP-EXT-01 (Phase 2) — the permission store.
 *
 * A package may ask for things it is not allowed to do by default: run an
 * install script, read a directory, reach the network. Nothing is granted by
 * default. A grant is an explicit, documented, expiring decision of the
 * project, and it lives in `nova.toml` next to the suppressions - one project
 * configuration file.
 *
 * ```toml
 * [[permissions]]
 * package = "@nova/charts"
 * capability = "install-script"
 * reason = "the package compiles its native chart renderer"
 * expires = "2026-12-31"
 * ```
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { parse as parseToml } from "smol-toml";
import { execFileSync } from "node:child_process";

/** The project configuration file that holds the grants. */
export const PERMISSION_CONFIG_FILE = "nova.toml";

/** The capability of running a package's install script. */
export const CAPABILITY_INSTALL_SCRIPT = "install-script";

/** One granted capability. */
export interface PermissionGrant {
  /** The package the grant is for. */
  package: string;
  /** The capability: "install-script", "fs:<path>" or "network:<host>". */
  capability: string;
  /** Why it was granted. */
  reason: string;
  /** ISO date after which the grant no longer applies. */
  expires?: string;
}

export interface PermissionStore {
  grants: PermissionGrant[];
  problems: string[];
}

/** An empty store. */
export function emptyPermissionStore(): PermissionStore {
  return { grants: [], problems: [] };
}

/**
 * Read the grants of a project.
 *
 * A malformed configuration is reported, never thrown: a project without
 * permissions is a normal project.
 */
export function loadPermissions(projectDir: string): PermissionStore {
  const store = emptyPermissionStore();
  const file = path.join(path.resolve(projectDir), PERMISSION_CONFIG_FILE);
  if (!fs.existsSync(file)) return store;

  let parsed: unknown;
  try {
    parsed = parseToml(fs.readFileSync(file, "utf-8"));
  } catch (err) {
    store.problems.push(
      `Could not parse ${PERMISSION_CONFIG_FILE}: ${err instanceof Error ? err.message : String(err)}`
    );
    return store;
  }

  const permissions = (parsed as Record<string, unknown>)?.permissions;
  if (permissions === undefined) return store;
  if (!Array.isArray(permissions)) {
    store.problems.push("[[permissions]] must be an array of tables.");
    return store;
  }

  for (const entry of permissions) {
    if (!entry || typeof entry !== "object") {
      store.problems.push("Every [[permissions]] entry must be a table.");
      continue;
    }
    const record = entry as Record<string, unknown>;
    const name = typeof record.package === "string" ? record.package.trim() : "";
    const capability = typeof record.capability === "string" ? record.capability.trim() : "";
    const reason = typeof record.reason === "string" ? record.reason.trim() : "";
    if (!name || !capability) {
      store.problems.push("A [[permissions]] entry needs a 'package' and a 'capability'.");
      continue;
    }
    if (!reason) {
      // DEP-2: a grant without a reason is not a decision.
      store.problems.push(
        `The grant for '${name}' (${capability}) has no reason, so it is not applied.`
      );
      continue;
    }
    const grant: PermissionGrant = { package: name, capability, reason };
    if (typeof record.expires === "string" && record.expires.trim().length > 0) {
      grant.expires = record.expires.trim();
    }
    store.grants.push(grant);
  }

  return store;
}

/** Is a grant expired? */
export function isExpiredGrant(grant: PermissionGrant, now: number = Date.now()): boolean {
  if (!grant.expires) return false;
  const until = Date.parse(grant.expires);
  if (!Number.isFinite(until)) return true; // an unparsable date is not a grant
  return until <= now;
}

/**
 * Is a capability granted for a package?
 *
 * An expired grant is not a grant - the capability goes back to denied, and
 * the store says so, so the user is told the decision has lapsed.
 */
export function isGranted(
  store: PermissionStore,
  packageName: string,
  capability: string,
  now: number = Date.now()
): boolean {
  return store.grants.some(
    (grant) =>
      grant.package === packageName &&
      grant.capability === capability &&
      !isExpiredGrant(grant, now)
  );
}

/** The grants for a package, with their expiry state. */
export function grantsFor(
  store: PermissionStore,
  packageName: string,
  now: number = Date.now()
): Array<PermissionGrant & { expired: boolean }> {
  return store.grants
    .filter((grant) => grant.package === packageName)
    .map((grant) => ({ ...grant, expired: isExpiredGrant(grant, now) }));
}

/** The capabilities a package declares (`nova.plugin.json` in the package). */
export interface DeclaredCapabilities {
  /** The filesystem paths the package asks for. */
  fs: string[];
  /** The hosts the package asks for. */
  network: string[];
}

/** Read the capabilities a package declares. */
export function readDeclaredCapabilities(packageDir: string): DeclaredCapabilities {
  const empty: DeclaredCapabilities = { fs: [], network: [] };
  const file = path.join(packageDir, "nova.plugin.json");
  if (!fs.existsSync(file)) return empty;
  try {
    const json = JSON.parse(fs.readFileSync(file, "utf-8"));
    const capabilities = json?.capabilities;
    if (!capabilities || typeof capabilities !== "object") return empty;
    return {
      fs: Array.isArray(capabilities.fs) ? capabilities.fs.filter((v: unknown) => typeof v === "string") : [],
      network: Array.isArray(capabilities.network)
        ? capabilities.network.filter((v: unknown) => typeof v === "string")
        : [],
    };
  } catch {
    return empty;
  }
}

/** The install scripts a package declares. */
export function readInstallScripts(packageDir: string): string[] {
  const file = path.join(packageDir, "package.json");
  if (!fs.existsSync(file)) return [];
  try {
    const json = JSON.parse(fs.readFileSync(file, "utf-8"));
    const scripts = json?.scripts ?? {};
    return ["preinstall", "install", "postinstall"].filter((name) =>
      typeof scripts[name] === "string"
    );
  } catch {
    return [];
  }
}

/**
 * Run a package's install lifecycle.
 *
 * This is only ever called for a package whose script the project **granted
 * explicitly** - the default is that no install script runs at all (PERM-2).
 *
 * npm is run through node (its own entry script) rather than through the
 * `npm.cmd` shim, because Node refuses to run a `.cmd` without a shell - and a
 * shell is exactly what a security tool should not put between itself and the
 * command line.
 */
export function runPackageScript(packageDir: string, script: string): void {
  const npm = npmCommand();
  execFileSync(npm.command, [...npm.prefixArgs, "run", script], {
    cwd: packageDir,
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 10 * 60 * 1000,
  });
}

/** The npm to run the scripts with. */
function npmCommand(): { command: string; prefixArgs: string[] } {
  const candidates: string[] = [];
  const execPath = process.env.npm_execpath;
  if (execPath && /npm/i.test(execPath)) candidates.push(execPath);
  // npm ships with Node: <node dir>/node_modules/npm/bin/npm-cli.js
  const nodeDir = path.dirname(process.execPath);
  candidates.push(path.join(nodeDir, "node_modules", "npm", "bin", "npm-cli.js"));
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return { command: process.execPath, prefixArgs: [candidate] };
    }
  }
  return { command: process.platform === "win32" ? "npm.cmd" : "npm", prefixArgs: [] };
}
