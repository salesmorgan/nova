/**
 * Example plugin demonstrating the Nova plugins framework.
 *
 * This plugin:
 * - Registers a custom diagnostic code for tracking plugin activity
 * - Provides an API extension for asset metadata
 * - Supports hot-reload via the assets watcher SSE channel
 *
 * Usage: Import and register this plugin in your Nova project's plugin configuration.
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

const SIMPLE_PLUGIN_SPEC: PluginSpec = {
  name: "simple-plugin",
  version: "0.1.0",
  description: "A simple example plugin for the Nova kernel",
  apiExtensions: {
    // Extend the asset metadata with plugin-specific fields
    asset: "simple-plugin-metadata",
  },
  hotReloadChannel: "assets",
};

// ---------------------------------------------------------------------------
// Plugin initialization
// ---------------------------------------------------------------------------

/** Returns the registered plugin spec. */
export function getPluginSpec(): PluginSpec {
  return SIMPLE_PLUGIN_SPEC;
}

/** Returns whether the plugin is valid. */
export function isPluginValid(): boolean {
  const { valid } = validatePluginSpec(SIMPLE_PLUGIN_SPEC);
  return valid;
}

/** Returns the diagnostics for the plugin spec. */
export function getPluginDiagnostics(): Diagnostic[] {
  const { diagnostics } = validatePluginSpec(SIMPLE_PLUGIN_SPEC);
  return diagnostics;
}

/** Handles hot-reload events for this plugin. */
export function handleHotReloadEvent(event: PluginHotReloadEvent): void {
  switch (event.action) {
    case "import":
      console.log(`[simple-plugin] Asset imported: ${event.path}`);
      break;
    case "remove":
      console.log(`[simple-plugin] Asset removed: ${event.path}`);
      break;
  }
}

/** Returns the loaded plugin instance. */
export function getLoadedPlugin(): LoadedPlugin {
  return loadPlugin(SIMPLE_PLUGIN_SPEC);
}

// ---------------------------------------------------------------------------
// Export the plugin spec for auto-registration
// ---------------------------------------------------------------------------

export default SIMPLE_PLUGIN_SPEC;