/**
 * Asset tracker plugin for Nova.
 *
 * This plugin:
 * - Tracks asset import/remove events via SSE
 * - Registers a custom diagnostic code for plugin activity
 * - Provides an API extension for asset metadata
 * - Supports hot-reload via the assets watcher channel
 */

import {
  registerPlugin,
  validatePluginSpec,
  loadPlugin,
  PluginSpec,
  PluginDiagnosticCodes,
  type Diagnostic,
  type PluginHotReloadEvent,
  type LoadedPlugin,
} from "../index";

// ---------------------------------------------------------------------------
// Plugin specification
// ---------------------------------------------------------------------------

const ASSET_TRACKER_PLUGIN_SPEC: PluginSpec = {
  name: "asset-tracker",
  version: "0.1.0",
  description: "Tracks asset imports and removes via diagnostics",
  apiExtensions: {
    // Extend asset metadata with plugin tracking info
    asset: "asset-tracker-metadata",
  },
  hotReloadChannel: "assets",
};

// ---------------------------------------------------------------------------
// Plugin state
// ---------------------------------------------------------------------------

/** In-memory tracking of asset events. */
const trackedAssets: Map<string, { action: "import" | "remove"; timestamp: number }> = new Map();

/** Returns the registered plugin spec. */
export function getPluginSpec(): PluginSpec {
  return ASSET_TRACKER_PLUGIN_SPEC;
}

/** Returns whether the plugin is valid. */
export function isPluginValid(): boolean {
  const { valid } = validatePluginSpec(ASSET_TRACKER_PLUGIN_SPEC);
  return valid;
}

/** Returns the diagnostics for the plugin spec. */
export function getPluginDiagnostics(): Diagnostic[] {
  const { diagnostics } = validatePluginSpec(ASSET_TRACKER_PLUGIN_SPEC);
  return diagnostics;
}

/** Handles hot-reload events for this plugin. */
export function handleHotReloadEvent(event: PluginHotReloadEvent): void {
  switch (event.action) {
    case "import":
      trackedAssets.set(event.path, { action: "import", timestamp: Date.now() });
      console.log(`[asset-tracker] Asset imported: ${event.path}`);
      break;
    case "remove":
      trackedAssets.delete(event.path);
      console.log(`[asset-tracker] Asset removed: ${event.path}`);
      break;
  }
}

/** Returns the current tracked assets. */
export function getTrackedAssets(): Map<string, { action: "import" | "remove"; timestamp: number }> {
  return trackedAssets;
}

/** Returns the loaded plugin instance. */
export function getLoadedPlugin(): LoadedPlugin {
  return loadPlugin(ASSET_TRACKER_PLUGIN_SPEC);
}

// ---------------------------------------------------------------------------
// Export the plugin spec for auto-registration
// ---------------------------------------------------------------------------

export default ASSET_TRACKER_PLUGIN_SPEC;