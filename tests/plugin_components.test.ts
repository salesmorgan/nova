import { describe, it, expect, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ProjectPipeline, exportIsrKey } from "@nova/web-engine";
import { DiagnosticCodes } from "@nova/diagnostics";

const dirs: string[] = [];

function tempProject(entry: string, routes?: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nova-plugin-components-"));
  dirs.push(dir);
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  const manifest: Record<string, unknown> = {
    name: "PluginComponents",
    version: "0.1.0",
    schemaVersion: 1,
    entry: "src/index.nv",
    packages: { "nova-plugin-acme": "1.0.0" },
  };
  if (routes) manifest.routes = routes;
  fs.writeFileSync(path.join(dir, "nova.project.json"), JSON.stringify(manifest));
  fs.writeFileSync(path.join(dir, "src", "index.nv"), entry);
  return dir;
}

function writePlugin(dir: string, manifest: unknown): string {
  const packageDir = path.join(dir, "node_modules", "nova-plugin-acme");
  fs.mkdirSync(packageDir, { recursive: true });
  const file = path.join(packageDir, "nova.plugin.json");
  fs.writeFileSync(file, typeof manifest === "string" ? manifest : JSON.stringify(manifest, null, 2));
  return file;
}

function badge(text = "From plugin") {
  return {
    name: "PluginBadge",
    template: {
      tag: "view",
      attributes: { class: "plugin-badge" },
      children: [{ tag: "text", attributes: { content: text } }],
    },
  };
}

const page = 'component App { render { view { PluginBadge } } }';

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir && fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("EXT-01: plugin page contributions", () => {
  it("registers a declarative component before validation and renders it", () => {
    const dir = tempProject(page);
    writePlugin(dir, { apiVersion: 1, contributes: { components: [badge()] } });
    const result = ProjectPipeline.runSync(dir);
    expect(result.success).toBe(true);
    expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    expect(result.html).toContain("plugin-badge");
    expect(result.html).toContain("From plugin");
    expect(result.graph?.getComponent("PluginBadge")?.uri).toBe("nova:sdk/PluginBadge");
  });

  it("ignores a malformed manifest and reports PROJ_INVALID_CONFIG", () => {
    const dir = tempProject(page);
    writePlugin(dir, "{ this is not json");
    const result = ProjectPipeline.runSync(dir);
    expect(result.success).toBe(false);
    expect(result.diagnostics.some((d) => d.code === DiagnosticCodes.PROJ_INVALID_CONFIG)).toBe(true);
    expect(result.html ?? "").not.toContain("plugin-badge");
  });

  it("ignores a plugin written for another API version and reports EXT_INCOMPATIBLE_API", () => {
    const dir = tempProject(page);
    writePlugin(dir, { apiVersion: 99, contributes: { components: [badge()] } });
    const result = ProjectPipeline.runSync(dir);
    expect(result.diagnostics.some((d) => d.code === DiagnosticCodes.EXT_INCOMPATIBLE_API)).toBe(true);
    expect(result.html ?? "").not.toContain("plugin-badge");
  });

  it("skips invalid component specs without failing the build", () => {
    const dir = tempProject('component App { render { view { text(content: "ok") } } }');
    writePlugin(dir, {
      contributes: { components: [{ name: "lowercase", template: { tag: "view" } }] },
    });
    const result = ProjectPipeline.runSync(dir);
    expect(result.success).toBe(true);
    expect(result.html).toContain("ok");
    expect(result.diagnostics.some((d) => d.severity === "error")).toBe(false);
    expect(
      result.diagnostics.some(
        (d) => d.code === DiagnosticCodes.PROJ_INVALID_CONFIG && d.severity === "warning"
      )
    ).toBe(true);
  });

  it("reports a duplicate contribution name as EXT_RESOLUTION_FAILED", () => {
    const dir = tempProject('component App { render { view { text(content: "ok") } } }');
    writePlugin(dir, { contributes: { components: [badge(), badge()] } });
    const result = ProjectPipeline.runSync(dir);
    expect(result.diagnostics.some((d) => d.code === DiagnosticCodes.EXT_RESOLUTION_FAILED)).toBe(true);
  });

  it("invalidates a cached route fragment when the plugin manifest changes", async () => {
    const dir = tempProject(page, { "/about": "src/About.nv" });
    fs.writeFileSync(
      path.join(dir, "src", "About.nv"),
      "component About { render { view { PluginBadge } } }"
    );
    const manifestFile = writePlugin(dir, { contributes: { components: [badge("One")] } });
    const first = await ProjectPipeline.runAsync(dir);
    expect(first.success).toBe(true);
    expect(first.routeFragmentInputs?.["/about"]?.html).toContain("One");

    writePlugin(dir, { contributes: { components: [badge("Two")] } });
    const second = await ProjectPipeline.runAsync(dir, {
      previousRouteFragments: first.routeFragmentInputs,
    });
    expect(second.routeFragmentInputs?.["/about"]?.reused).toBe(false);
    expect(second.routeFragmentInputs?.["/about"]?.html).toContain("Two");
    expect(fs.existsSync(manifestFile)).toBe(true);
  });

  it("includes the plugin manifest in the export cache key", () => {
    const dir = tempProject(page);
    writePlugin(dir, { contributes: { components: [badge("One")] } });
    const first = exportIsrKey(dir);
    writePlugin(dir, { contributes: { components: [badge("Two")] } });
    expect(exportIsrKey(dir)).not.toBe(first);
  });
});
