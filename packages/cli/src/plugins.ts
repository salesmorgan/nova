import * as fs from "node:fs";
import * as path from "node:path";
import { loadPermissions, isGranted, grantsFor } from "./permissions.js";
import { readManifest } from "./packages.js";

/**
 * The plugin commands (EXT-01, Phase 2b).
 *
 * `nova plugins list` shows the plugins the project has installed, the
 * capabilities they declare, and which of those the project has actually
 * approved. A plugin that asks for more than it was granted is refused at
 * runtime - the host checks every privileged call.
 */

export interface PluginListResult {
  ok: boolean;
  output: string;
  exitCode: number;
}

export interface PluginSummary {
  name: string;
  installed: boolean;
  entry?: string;
  apiVersion?: number;
  declared: { fs: string[]; network: string[] };
  granted: string[];
  missing: string[];
}

const PLUGIN_MANIFEST = "nova.plugin.json";

/** The plugin manifest of an installed package, if it has one. */
export function readPluginManifest(packageDir: string): any | null {
  const manifestPath = path.join(packageDir, PLUGIN_MANIFEST);
  if (!fs.existsSync(manifestPath)) return null;
  try {
    return JSON.parse(fs.readFileSync(manifestPath, "utf-8"));
  } catch {
    return null;
  }
}

/** The plugins of a project, with what they declare and what was approved. */
export function listPlugins(projectDir: string): PluginSummary[] {
  const manifest = readManifest(projectDir);
  const packages = (manifest && manifest.packages) || {};
  const store = loadPermissions(projectDir);
  const summaries: PluginSummary[] = [];

  for (const name of Object.keys(packages)) {
    const packageDir = path.join(projectDir, "node_modules", ...name.split("/"));
    const installed = fs.existsSync(packageDir);
    const plugin = installed ? readPluginManifest(packageDir) : null;
    const declaredFs: string[] = Array.isArray(plugin?.capabilities?.fs) ? plugin.capabilities.fs : [];
    const declaredNetwork: string[] = Array.isArray(plugin?.capabilities?.network)
      ? plugin.capabilities.network
      : [];

    const wanted = [
      ...declaredFs.map((scope) => `fs:${scope}`),
      ...declaredNetwork.map((host) => `network:${host}`),
    ];
    const granted: string[] = [];
    const missing: string[] = [];
    for (const capability of wanted) {
      if (isGranted(store, name, capability)) granted.push(capability);
      else missing.push(capability);
    }
    // The grants the project has that the plugin did not even ask for.
    for (const grant of grantsFor(store, name)) {
      if (!grant.expired && !granted.includes(grant.capability)) granted.push(grant.capability);
    }

    summaries.push({
      name,
      installed,
      entry: typeof plugin?.entry === "string" ? plugin.entry : undefined,
      apiVersion: typeof plugin?.apiVersion === "number" ? plugin.apiVersion : undefined,
      declared: { fs: declaredFs, network: declaredNetwork },
      granted,
      missing,
    });
  }
  return summaries;
}

/** `nova plugins list` */
export function pluginsListResult(
  projectDir: string,
  options: { json?: boolean } = {}
): PluginListResult {
  const plugins = listPlugins(projectDir);

  if (options.json) {
    return { ok: true, exitCode: 0, output: JSON.stringify({ plugins }, null, 2) };
  }

  if (plugins.length === 0) {
    return {
      ok: true,
      exitCode: 0,
      output: "No plugins in this project. Add one with: nova add <package>",
    };
  }

  const lines: string[] = [];
  for (const plugin of plugins) {
    lines.push(`${plugin.name}${plugin.installed ? "" : "  (not installed)"}`);
    if (plugin.entry) lines.push(`  entry      ${plugin.entry}`);
    lines.push(`  api        ${plugin.apiVersion ?? 1}`);
    for (const scope of plugin.declared.fs) {
      const capability = `fs:${scope}`;
      lines.push(
        `  ${plugin.granted.includes(capability) ? "granted " : "NEEDS    "} ${capability}`
      );
    }
    for (const host of plugin.declared.network) {
      const capability = `network:${host}`;
      lines.push(
        `  ${plugin.granted.includes(capability) ? "granted " : "NEEDS    "} ${capability}`
      );
    }
    if (plugin.missing.length > 0) {
      lines.push(
        `  A call that needs one of these is refused, and reported as NOVA-EXT-8002.`
      );
      lines.push(`  Approve one with a [[permissions]] entry in nova.toml.`);
    }
    lines.push("");
  }
  return { ok: true, exitCode: 0, output: lines.join("\n").trimEnd() };
}
