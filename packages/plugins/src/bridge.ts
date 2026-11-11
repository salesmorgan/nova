/**
 * The bridge between the two plugin layers.
 *
 * Two systems have deliberately separate jobs:
 *
 *   - The **runtime** (`PluginHost` in `@nova/web-engine`) is the sandboxed
 *     executor: it discovers installed packages shipping `nova.plugin.json`,
 *     runs their workers and enforces the capability checks. It is a
 *     security surface, so it stays out of the SDK.
 *
 *   - The **SDK** (`@nova/plugins`) is the author-facing programming
 *     surface: the `PluginSpec` shape, the validation diagnostics and the
 *     registration/lifecycle events.
 *
 * This module is the contract between them: it derives an author-facing
 * `PluginSpec` from a runtime-discovered manifest, registers a batch of
 * discovered plugins through the normal SDK path and routes hot-reload
 * events to the plugins that declared a channel.
 */

import type { Diagnostic } from "@nova/diagnostics";
import { validatePluginSpec, loadPlugin, type PluginSpec, type LoadedPlugin, type PluginHotReloadEvent } from "./index";

/** The manifest shape the runtime discovers (the subset the SDK cares about). */
export interface BridgeManifest {
  /** The worker script; ignored here (the runtime's concern). */
  entry?: string;
  /** The package's own version, when the manifest says one. */
  version?: string;
  /** The author-written description. */
  description?: string;
  /** The declarative API extensions (the SDK surface). */
  apiExtensions?: Record<string, string>;
  /** The hot-reload channel the plugin consumes ("assets" today). */
  hotReloadChannel?: string;
  /** The capabilities the plugin asks for (the runtime's check list). */
  capabilities?: { fs?: string[]; network?: string[] };
  /** The plugin API version. */
  apiVersion?: number;
}

/** One runtime-discovered plugin, in the shape the bridge accepts. */
export interface DiscoveredPluginManifest {
  name: string;
  manifest?: BridgeManifest;
}

/** Derives the author-facing spec from a runtime manifest (plus its diagnostics). */
export function specFromBridgeManifest(
  packageName: string,
  manifest?: BridgeManifest
): { spec?: PluginSpec; diagnostics: Diagnostic[] } {
  const spec: PluginSpec = {
    name: packageName,
    version:
      typeof manifest?.version === "string" && manifest.version.trim().length > 0
        ? manifest.version.trim()
        : "0.0.0",
    description: typeof manifest?.description === "string" ? manifest.description.trim() : "",
    apiExtensions: manifest?.apiExtensions,
    hotReloadChannel: typeof manifest?.hotReloadChannel === "string" ? manifest.hotReloadChannel : undefined,
  };
  const { valid, spec: validated, diagnostics } = validatePluginSpec(spec);
  if (!valid || !validated) return { diagnostics };
  return { spec: validated, diagnostics };
}

/**
 * Registers a batch of runtime-discovered plugins through the normal SDK
 * path. A plugin whose derived spec fails validation is dropped (its
 * diagnostics come along); the rest answer as `active` `LoadedPlugin`s.
 */
export function registerDiscoveredPlugins(entries: DiscoveredPluginManifest[]): {
  plugins: LoadedPlugin[];
  diagnostics: Diagnostic[];
} {
  const plugins: LoadedPlugin[] = [];
  const diagnostics: Diagnostic[] = [];
  for (const { name, manifest } of entries) {
    const { spec, diagnostics: specDiagnostics } = specFromBridgeManifest(name, manifest);
    diagnostics.push(...specDiagnostics);
    if (spec) plugins.push(loadPlugin(spec));
  }
  return { plugins, diagnostics };
}

/**
 * Routes a hot-reload event to the loaded plugins that declared the event's
 * channel (`pluginId` names the channel — "assets" today). Answers the
 * matched plugins so the runtime can report who reacted.
 */
export function dispatchHotReloadEvent(
  plugins: LoadedPlugin[],
  event: PluginHotReloadEvent
): LoadedPlugin[] {
  const channel = event.pluginId || "assets";
  return plugins.filter((plugin) => plugin.active && plugin.spec.hotReloadChannel === channel);
}
