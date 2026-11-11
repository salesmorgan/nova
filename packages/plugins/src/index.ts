/**
 * @nova/plugins - the Nova plugins engine.
 *
 * Provides a framework for extending the Nova kernel with custom plugins.
 * Plugins can register diagnostics, modify document compilation, and add
 * new API endpoints to the dev server. Supports hot-reload via SSE.
 *
 * Reference: GAP-PLUGIN-01 (plugin framework scaffold).
 */

import type { Diagnostic } from "@nova/diagnostics";

// ---------------------------------------------------------------------------
// Plugin metadata
// ---------------------------------------------------------------------------

/** Unique plugin identifier. */
export type PluginId = string;

/** Plugin specification returned by a plugin module. */
export interface PluginSpec {
  /** Human-readable plugin name. */
  name: string;
  /** Plugin version. */
  version: string;
  /** Description of the plugin's capabilities. */
  description: string;
  /** Optional API extensions the plugin provides. */
  apiExtensions?: Record<string, string>;
  /** Optional hot-reload event channel. */
  hotReloadChannel?: string;
}

// ---------------------------------------------------------------------------
// Plugin diagnostics
// ---------------------------------------------------------------------------

/** Codes for plugin-related diagnostics. */
export enum PluginDiagnosticCodes {
  PLUGIN_LOAD_ERROR = "diag-plugin-load-error",
  INVALID_PLUGIN_SPEC = "diag-invalid-plugin-spec",
  PLUGIN_HOT_RELOAD_UNSUPPORTED = "diag-plugin-hot-reload-unsupported",
}

/** Plugin hot-reload event payload. */
export interface PluginHotReloadEvent {
  pluginId: PluginId;
  action: "import" | "remove";
  path: string;
}

/** Creates a plugin diagnostic. */
function pluginDiagnostic(
  code: PluginDiagnosticCodes,
  severity: "error" | "warning",
  title: string,
  message: string,
  uri = "nova.plugin.json",
  revision = 1
): Diagnostic {
  return {
    id: `diag-plugin-${code}`,
    code,
    severity,
    impact: severity === "error" ? "blocking" : "degraded",
    recovery: severity === "error" ? "needs-user-action" : "continue",
    origin: "nova-plugins",
    title,
    message,
    fingerprint: `fp:${code}:${uri}:${revision}`,
    projectRevision: revision,
    primary: { uri, start: 0, end: 0 },
    tags: [],
  };
}

/** Diagnoses a plugin specification object. */
export function validatePluginSpec(spec: unknown): { valid: boolean; spec?: PluginSpec; diagnostics: Diagnostic[] } {
  const diagnostics: Diagnostic[] = [];

  if (spec === undefined || spec === null) {
    diagnostics.push(
      pluginDiagnostic(
        PluginDiagnosticCodes.PLUGIN_LOAD_ERROR,
        "error",
        "Missing plugin specification",
        "Expected a plugin specification object.",
        "nova.plugin.json",
        1
      )
    );
    return { valid: false, diagnostics };
  }

  if (typeof spec !== "object") {
    diagnostics.push(
      pluginDiagnostic(
        PluginDiagnosticCodes.INVALID_PLUGIN_SPEC,
        "error",
        "Invalid plugin specification",
        "Plugin specification must be an object.",
        "nova.plugin.json",
        1
      )
    );
    return { valid: false, diagnostics };
  }

  const s = spec as Record<string, unknown>;

  // Validate required fields
  const name = typeof s.name === "string" ? s.name.trim() : "";
  if (!name) {
    diagnostics.push(
      pluginDiagnostic(
        PluginDiagnosticCodes.INVALID_PLUGIN_SPEC,
        "error",
        "Invalid plugin name",
        "Plugin must have a non-empty 'name' field.",
        "nova.plugin.json",
        1
      )
    );
  }

  const version = typeof s.version === "string" ? s.version.trim() : "";
  if (!version) {
    diagnostics.push(
      pluginDiagnostic(
        PluginDiagnosticCodes.INVALID_PLUGIN_SPEC,
        "error",
        "Invalid plugin version",
        "Plugin must have a non-empty 'version' field.",
        "nova.plugin.json",
        1
      )
    );
  }

  const hotReloadChannel = typeof s.hotReloadChannel === "string" ? s.hotReloadChannel.trim() : "";
  if (hotReloadChannel && hotReloadChannel !== "assets") {
    diagnostics.push(
      pluginDiagnostic(
        PluginDiagnosticCodes.PLUGIN_HOT_RELOAD_UNSUPPORTED,
        "warning",
        "Unsupported hot-reload channel",
        `Plugin hot-reload channel "${hotReloadChannel}" is not supported. Only "assets" is supported.`,
        "nova.plugin.json",
        1
      )
    );
  }

  if (diagnostics.some((d) => d.severity === "error")) {
    return { valid: false, diagnostics };
  }

  const validSpec: PluginSpec = {
    name: name || "unnamed-plugin",
    version: version || "0.0.1",
    description: typeof s.description === "string" ? s.description.trim() : "",
    apiExtensions:
      typeof s.apiExtensions === "object" && s.apiExtensions !== null
        ? (s.apiExtensions as Record<string, string>)
        : undefined,
    hotReloadChannel: hotReloadChannel || undefined,
  };

  return { valid: true, spec: validSpec, diagnostics };
}

/** Registers a plugin with the kernel, returning its spec and diagnostics. */
export function registerPlugin(spec: PluginSpec): { spec: PluginSpec; diagnostics: Diagnostic[] } {
  const { valid, diagnostics } = validatePluginSpec(spec);
  if (!valid) {
    return { spec: { name: "invalid", version: "0.0.0", description: "" }, diagnostics };
  }
  return { spec, diagnostics };
}

// ---------------------------------------------------------------------------
// Plugin discovery
// ---------------------------------------------------------------------------

/** Loaded plugin instance. */
export interface LoadedPlugin {
  /** Plugin identifier. */
  id: PluginId;
  /** Plugin specification. */
  spec: PluginSpec;
  /** Indicates whether the plugin is active. */
  active: boolean;
}

/** Loads a plugin from a specification. */
export function loadPlugin(spec: PluginSpec): LoadedPlugin {
  const { valid, diagnostics } = validatePluginSpec(spec);
  if (!valid) {
    return { id: spec.name, spec: { name: "invalid", version: "0.0.0", description: "" }, active: false };
  }
  return { id: spec.name, spec, active: true };
}

// ---------------------------------------------------------------------------
// Exports
// ---------------------------------------------------------------------------

export type { Diagnostic };
export * from "./bridge";
export * from "./runtime";
export * from "./example-hooks";