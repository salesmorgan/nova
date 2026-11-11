import { describe, it, expect, beforeEach } from "vitest";
import {
  registerHotReloadSink,
  emitHotReloadEvent,
  hasHotReloadSinks,
  hotReloadChannelOf,
  installExamplePluginHooks,
  ASSETS_HOT_RELOAD_CHANNEL,
  type PluginHotReloadEvent,
} from "@nova/plugins";
import * as assetTracker from "../packages/plugins/src/example/asset-tracker-plugin";
import * as diagnosticTracker from "../packages/plugins/src/example/diagnostic-tracker-plugin";

const importEvent = (path: string): PluginHotReloadEvent => ({ pluginId: "assets", action: "import", path });
const removeEvent = (path: string): PluginHotReloadEvent => ({ pluginId: "assets", action: "remove", path });

beforeEach(() => {
  assetTracker.getTrackedAssets().clear();
  diagnosticTracker.getTrackedDiagnostics().clear();
});

describe("the hot-reload sink registry", () => {
  it("delivers an event only to the sinks on its channel", () => {
    const got: string[] = [];
    const off = registerHotReloadSink("assets", (ev) => got.push(`assets:${ev.path}`));
    const offOther = registerHotReloadSink("future", (ev) => got.push(`future:${ev.path}`));
    const delivered = emitHotReloadEvent(importEvent("assets/one.png"));
    expect(delivered).toBe(1);
    expect(got).toEqual(["assets:assets/one.png"]);
    off();
    offOther();
  });

  it("treats a missing pluginId as the assets channel", () => {
    expect(hotReloadChannelOf({ pluginId: "", action: "import", path: "a" })).toBe(ASSETS_HOT_RELOAD_CHANNEL);
    expect(hotReloadChannelOf({ pluginId: "media", action: "import", path: "a" })).toBe("media");
  });

  it("dedupes re-installing the identical sink", () => {
    const got: string[] = [];
    const sink = (ev: PluginHotReloadEvent) => got.push(ev.path);
    registerHotReloadSink("assets", sink);
    const installed = emitHotReloadEvent(importEvent("assets/dup.png"));
    expect(got).toEqual(["assets/dup.png"]);
    const off = registerHotReloadSink("assets", sink);
    expect(emitHotReloadEvent(importEvent("assets/dup2.png"))).toBe(1);
    off();
  });

  it("isolates a failing sink from the others", () => {
    const got: string[] = [];
    const off = registerHotReloadSink("assets", () => {
      throw new Error("dead plugin");
    });
    const offGood = registerHotReloadSink("assets", (ev) => got.push(ev.path));
    const delivered = emitHotReloadEvent(importEvent("assets/isolate.png"));
    expect(delivered).toBe(1);
    expect(got).toEqual(["assets/isolate.png"]);
    off();
    offGood();
    expect(hasHotReloadSinks("assets")).toBe(false);
  });

  it("answers 0 deliveries when no sink listens", () => {
    expect(emitHotReloadEvent({ pluginId: "nobody", action: "remove", path: "a" })).toBe(0);
  });
});

describe("the example plugin hooks (installed on the assets channel)", () => {
  it("routes asset import/remove events into the trackers", () => {
    const hooks = installExamplePluginHooks();
    try {
      emitHotReloadEvent(importEvent("assets/track.png"));
      const tracked = assetTracker.getTrackedAssets().get("assets/track.png");
      expect(tracked).toEqual({ action: "import", timestamp: expect.any(Number) });
      const diags = [...diagnosticTracker.getTrackedDiagnostics().values()];
      expect(diags.some((d) => d.message.includes("assets/track.png"))).toBe(true);

      emitHotReloadEvent(removeEvent("assets/track.png"));
      expect(assetTracker.getTrackedAssets().has("assets/track.png")).toBe(false);
    } finally {
      hooks.uninstall();
    }
  });

  it("stops the trackers after uninstall", () => {
    const hooks = installExamplePluginHooks();
    hooks.uninstall();
    emitHotReloadEvent(importEvent("assets/silent.png"));
    expect(assetTracker.getTrackedAssets().has("assets/silent.png")).toBe(false);
  });

  it("idempotently reinstalls the same hooks", () => {
    const first = installExamplePluginHooks();
    const second = installExamplePluginHooks();
    emitHotReloadEvent(importEvent("assets/once.png"));
    expect(assetTracker.getTrackedAssets().get("assets/once.png")).toEqual({
      action: "import",
      timestamp: expect.any(Number),
    });
    second.uninstall();
    first.uninstall();
  });
});
