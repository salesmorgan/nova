import { describe, it, expect } from "vitest";
import {
  validatePluginSpec,
  registerPlugin,
  loadPlugin,
  PluginDiagnosticCodes,
  type PluginSpec,
} from "@nova/plugins";

describe("validatePluginSpec", () => {
  it("accepts a complete spec and returns it intact", () => {
    const spec: PluginSpec = {
      name: "my-plugin",
      version: "1.2.3",
      description: "Does things",
      apiExtensions: { asset: "my-tag" },
      hotReloadChannel: "assets",
    };
    const result = validatePluginSpec(spec);
    expect(result.valid).toBe(true);
    expect(result.spec).toEqual(spec);
    expect(result.diagnostics).toEqual([]);
  });

  it("accepts a minimal spec without optional fields", () => {
    const result = validatePluginSpec({ name: "bare", version: "0.1.0", description: "" });
    expect(result.valid).toBe(true);
    expect(result.spec).toEqual({ name: "bare", version: "0.1.0", description: "" });
  });

  it("rejects a missing specification object", () => {
    const result = validatePluginSpec(undefined);
    expect(result.valid).toBe(false);
    expect(result.spec).toBeUndefined();
    expect(result.diagnostics).toHaveLength(1);
    expect(result.diagnostics[0].code).toBe(PluginDiagnosticCodes.PLUGIN_LOAD_ERROR);
    expect(result.diagnostics[0].severity).toBe("error");
  });

  it("rejects a null specification object", () => {
    const result = validatePluginSpec(null);
    expect(result.valid).toBe(false);
    expect(result.diagnostics[0].code).toBe(PluginDiagnosticCodes.PLUGIN_LOAD_ERROR);
  });

  it("rejects a specification that is not an object", () => {
    const result = validatePluginSpec("not an object");
    expect(result.valid).toBe(false);
    expect(result.diagnostics[0].code).toBe(PluginDiagnosticCodes.INVALID_PLUGIN_SPEC);
  });

  it("rejects a spec without a name and reports the field-specific diagnostic", () => {
    const result = validatePluginSpec({ name: "", version: "1.0.0", description: "" });
    expect(result.valid).toBe(false);
    const codes = result.diagnostics.map((d) => d.code);
    expect(codes).toContain(PluginDiagnosticCodes.INVALID_PLUGIN_SPEC);
  });

  it("rejects a spec without a version and reports the field-specific diagnostic", () => {
    const result = validatePluginSpec({ name: "x", version: "", description: "" });
    expect(result.valid).toBe(false);
    expect(result.diagnostics.some((d) => d.code === PluginDiagnosticCodes.INVALID_PLUGIN_SPEC)).toBe(true);
  });

  it("reports a warning for an unsupported hot-reload channel but stays valid", () => {
    const result = validatePluginSpec({
      name: "hot",
      version: "1.0.0",
      description: "",
      hotReloadChannel: "network",
    });
    expect(result.valid).toBe(true);
    expect(result.diagnostics).toHaveLength(1);
    expect(result.diagnostics[0].code).toBe(PluginDiagnosticCodes.PLUGIN_HOT_RELOAD_UNSUPPORTED);
    expect(result.diagnostics[0].severity).toBe("warning");
  });

  it("accepts the supported hot-reload channel without a diagnostic", () => {
    const result = validatePluginSpec({
      name: "hot",
      version: "1.0.0",
      description: "",
      hotReloadChannel: "assets",
    });
    expect(result.valid).toBe(true);
    expect(result.diagnostics).toEqual([]);
  });

  it("preserves the diagnostic shape (origin, fingerprint, primary)", () => {
    const result = validatePluginSpec(undefined);
    const d = result.diagnostics[0];
    expect(d.origin).toBe("nova-plugins");
    expect(d.fingerprint).toContain("fp:");
    expect(d.primary).toEqual({ uri: "nova.plugin.json", start: 0, end: 0 });
    expect(typeof d.id).toBe("string");
    expect(typeof d.message).toBe("string");
  });
});

describe("registerPlugin", () => {
  it("registers a valid spec and answers what it holds", () => {
    const spec: PluginSpec = { name: "good", version: "2.0.0", description: "" };
    const result = registerPlugin(spec);
    expect(result.spec.name).toBe("good");
    expect(result.diagnostics).toEqual([]);
  });

  it("answers with a placeholder spec when the registration is invalid", () => {
    const bad = { name: "", version: "", description: "" } as PluginSpec;
    const result = registerPlugin(bad);
    expect(result.spec.name).toBe("invalid");
    expect(result.diagnostics.length).toBeGreaterThan(0);
  });
});

describe("loadPlugin", () => {
  it("loads a valid plugin as active, keyed by name", () => {
    const spec: PluginSpec = { name: "loader", version: "1.0.0", description: "" };
    const loaded = loadPlugin(spec);
    expect(loaded.id).toBe("loader");
    expect(loaded.spec).toEqual(spec);
    expect(loaded.active).toBe(true);
  });

  it("keeps an invalid plugin inactive", () => {
    const bad = { name: "", version: "", description: "" } as PluginSpec;
    const loaded = loadPlugin(bad);
    expect(loaded.active).toBe(false);
    expect(loaded.spec.name).toBe("invalid");
  });
});
