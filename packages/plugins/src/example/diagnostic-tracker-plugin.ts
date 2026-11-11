/**
 * Diagnostic tracking plugin for Nova.
 *
 * This plugin:
 * - Registers a custom diagnostic code for tracking plugin activity
 * - Provides diagnostics when assets are imported/removed
 * - Integrates with the SSE hot-reload channel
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

const DIAGNOSTIC_TRACKER_PLUGIN_SPEC: PluginSpec = {
  name: "diagnostic-tracker",
  version: "0.1.0",
  description: "Tracks diagnostic activity via custom codes",
  apiExtensions: {
    // Extend the diagnostics system with plugin-specific codes
    diagnostics: "diagnostic-tracker-metadata",
  },
  hotReloadChannel: "assets",
};

// ---------------------------------------------------------------------------
// Plugin state
// ---------------------------------------------------------------------------

/** Tracks plugin-related diagnostics. */
const trackedDiagnostics: Map<string, { code: string; message: string; timestamp: number }> = new Map();

// ---------------------------------------------------------------------------
// Plugin initialization
// ---------------------------------------------------------------------------

/** Returns the registered plugin spec. */
export function getPluginSpec(): PluginSpec {
  return DIAGNOSTIC_TRACKER_PLUGIN_SPEC;
}

/** Returns whether the plugin is valid. */
export function isPluginValid(): boolean {
  const { valid } = validatePluginSpec(DIAGNOSTIC_TRACKER_PLUGIN_SPEC);
  return valid;
}

/** Returns the diagnostics for the plugin spec. */
export function getPluginDiagnostics(): Diagnostic[] {
  const { diagnostics } = validatePluginSpec(DIAGNOSTIC_TRACKER_PLUGIN_SPEC);
  return diagnostics;
}

/** Handles hot-reload events for this plugin. */
export function handleHotReloadEvent(event: PluginHotReloadEvent): void {
  switch (event.action) {
    case "import":
      trackedDiagnostics.set(`diag-${Date.now()}`, {
        code: "diag-plugin-diagnostic-import",
        message: `Asset imported: ${event.path}`,
        timestamp: Date.now(),
      });
      console.log(`[diagnostic-tracker] Asset imported: ${event.path}`);
      break;
    case "remove":
      // Remove old tracked diagnostics for this asset path
      trackedDiagnostics.forEach((d, key) => {
        if (d.message.includes(event.path)) {
          trackedDiagnostics.delete(key);
        }
      });
      console.log(`[diagnostic-tracker] Asset removed: ${event.path}`);
      break;
  }
}

/** Returns the current tracked diagnostics. */
export function getTrackedDiagnostics(): Map<string, { code: string; message: string; timestamp: number }> {
  return trackedDiagnostics;
}

/** Returns the loaded plugin instance. */
export function getLoadedPlugin(): LoadedPlugin {
  return loadPlugin(DIAGNOSTIC_TRACKER_PLUGIN_SPEC);
}

// ---------------------------------------------------------------------------
// Export the plugin spec for auto-registration
// ---------------------------------------------------------------------------

export default DIAGNOSTIC_TRACKER_PLUGIN_SPEC;