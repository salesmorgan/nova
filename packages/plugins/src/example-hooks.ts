/**
 * Installs the example plugins as hot-reload sinks.
 *
 * The DevServer calls `installExamplePluginHooks()` on startup so the
 * ship-with examples actually react to asset events: the asset tracker
 * records import/remove activity, the diagnostic tracker raises a
 * diagnostic and the simple plugin proves the wiring end-to-end.
 *
 * Installation is idempotent (the sink registry dedupes), so calling it
 * once per DevServer — or once per process — is equally safe. `uninstall`
 * is what a test embedder uses to silence them again.
 */

import { registerHotReloadSink, ASSETS_HOT_RELOAD_CHANNEL } from "./runtime";
import * as simplePlugin from "./example/simple-plugin";
import * as assetTrackerPlugin from "./example/asset-tracker-plugin";
import * as diagnosticTrackerPlugin from "./example/diagnostic-tracker-plugin";

let installed = 0;

export interface ExamplePluginHooks {
  /** Removes every installed sink (each hook unsubscribes). */
  uninstall: () => void;
}

export function installExamplePluginHooks(): ExamplePluginHooks {
  const uninstalled = [
    registerHotReloadSink(ASSETS_HOT_RELOAD_CHANNEL, (event) => simplePlugin.handleHotReloadEvent(event)),
    registerHotReloadSink(ASSETS_HOT_RELOAD_CHANNEL, (event) => assetTrackerPlugin.handleHotReloadEvent(event)),
    registerHotReloadSink(ASSETS_HOT_RELOAD_CHANNEL, (event) => diagnosticTrackerPlugin.handleHotReloadEvent(event)),
  ];
  installed += 1;
  return {
    uninstall: () => {
      uninstalled.forEach((remove) => remove());
      installed = Math.max(0, installed - 1);
    },
  };
}

/** Answers whether a call is likely duplicate of an already-live install. */
export function examplePluginHookInstallCount(): number {
  return installed;
}
