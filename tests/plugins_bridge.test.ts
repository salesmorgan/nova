import { describe, it, expect } from "vitest";
import {
  specFromBridgeManifest,
  registerDiscoveredPlugins,
  dispatchHotReloadEvent,
} from "@nova/plugins";

describe("specFromBridgeManifest", () => {
  it("derives the author-facing spec from a runtime manifest", () => {
    const { spec, diagnostics } = specFromBridgeManifest("@acme/helper", {
      entry: "worker.js",
      version: "1.4.2",
      description: " A helper plugin ",
      apiExtensions: { asset: "helper-metadata" },
      hotReloadChannel: "assets",
      capabilities: { fs: ["src/index.nv"] },
      apiVersion: 1,
    });
    expect(diagnostics).toEqual([]);
    expect(spec).toEqual({
      name: "@acme/helper",
      version: "1.4.2",
      description: "A helper plugin",
      apiExtensions: { asset: "helper-metadata" },
      hotReloadChannel: "assets",
    });
  });

  it("falls back to defaults when the manifest says nothing", () => {
    const { spec } = specFromBridgeManifest("bare-plugin", { entry: "worker.js" });
    expect(spec).toEqual({
      name: "bare-plugin",
      version: "0.0.0",
      description: "",
    });
  });

  it("tolerates a manifest that is missing entirely", () => {
    const { spec } = specFromBridgeManifest("still-nameable");
    expect(spec?.name).toBe("still-nameable");
    expect(spec?.version).toBe("0.0.0");
  });
});

describe("registerDiscoveredPlugins", () => {
  it("registers discovered plugins as active, keyed by package name", () => {
    const { plugins, diagnostics } = registerDiscoveredPlugins([
      { name: "one", manifest: { entry: "w.js", version: "1.0.0" } },
      { name: "two", manifest: { entry: "w.js", version: "2.0.0", hotReloadChannel: "assets" } },
    ]);
    expect(diagnostics).toEqual([]);
    expect(plugins.map((p) => ({ id: p.id, active: p.active }))).toEqual([
      { id: "one", active: true },
      { id: "two", active: true },
    ]);
    expect(plugins[1].spec.hotReloadChannel).toBe("assets");
  });

  it("carries the validation diagnostics and skips nothing valid", () => {
    const { plugins, diagnostics } = registerDiscoveredPlugins([
      { name: "", manifest: undefined },
      { name: "good", manifest: { entry: "w.js" } },
    ]);
    expect(diagnostics.length).toBeGreaterThan(0);
    expect(plugins.map((p) => p.id)).toEqual(["good"]);
  });

  it("answers an empty result for an empty project", () => {
    expect(registerDiscoveredPlugins([])).toEqual({ plugins: [], diagnostics: [] });
  });
});

describe("dispatchHotReloadEvent", () => {
  const loaded = registerDiscoveredPlugins([
    { name: "assets-watcher", manifest: { hotReloadChannel: "assets" } },
    { name: "no-channel", manifest: {} },
    { name: "other-channel", manifest: { hotReloadChannel: "future-channel" } },
  ]).plugins;

  it("matches only the plugins that declared the event's channel", () => {
    const matched = dispatchHotReloadEvent(loaded, { pluginId: "assets", action: "import", path: "assets/x.png" });
    expect(matched.map((p) => p.id)).toEqual(["assets-watcher"]);
  });

  it("matches nothing when no plugin declared the channel", () => {
    expect(dispatchHotReloadEvent(loaded, { pluginId: "network", action: "import", path: "a" })).toEqual([]);
  });

  it("treats a missing pluginId as the assets channel", () => {
    const matched = dispatchHotReloadEvent(loaded, { pluginId: "", action: "remove", path: "assets/x.png" });
    expect(matched.map((p) => p.id)).toEqual(["assets-watcher"]);
  });
});
