import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { discoverPluginPackageNames, DevServer } from "@nova/web-engine";

/**
 * A scratch project with installed plugin packages (including scoped ones)
 * that are NOT declared in the manifest — the auto-discovery must find them.
 */
let dir = "";
let server: DevServer | undefined;
let port = 0;

function makeProject(manifestPackages?: Record<string, string>): string {
  const root = path.join(
    process.cwd(),
    `tmp-plugins-autodiscover-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
  );
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "nova.project.json"),
    JSON.stringify(
      { name: "PluginAuto", version: "0.1.0", schemaVersion: 1, entry: "src/index.nv", packages: manifestPackages },
      null,
      2
    )
  );
  fs.writeFileSync(
    path.join(root, "src", "index.nv"),
    `component App {\n  render {\n    view {\n      text(content: "plugins")\n    }\n  }\n}\n`
  );
  const pluginDir = path.join(root, "node_modules", "test-helper-plugin");
  fs.mkdirSync(pluginDir, { recursive: true });
  fs.writeFileSync(
    path.join(pluginDir, "nova.plugin.json"),
    JSON.stringify({ entry: "worker.js", apiVersion: 1 }, null, 2)
  );
  fs.writeFileSync(
    path.join(pluginDir, "worker.js"),
    [
      `const { parentPort } = require("node:worker_threads");`,
      `parentPort.on("message", (message) => {`,
      `  if (!message || message.__novaType !== "plugin-call") return;`,
      `  if (message.operation === "ping") {`,
      `    parentPort.postMessage({ __novaType: "plugin-result", id: message.id, ok: true, value: { pong: true } });`,
      `    return;`,
      `  }`,
      `  parentPort.postMessage({ __novaType: "plugin-result", id: message.id, ok: false, error: "Unknown operation" });`,
      `});`,
    ].join("\n")
  );
  // A scoped plugin too.
  const scopedDir = path.join(root, "node_modules", "@acme", "scoped-plugin");
  fs.mkdirSync(scopedDir, { recursive: true });
  fs.writeFileSync(
    path.join(scopedDir, "nova.plugin.json"),
    JSON.stringify({ entry: "worker.js", apiVersion: 1 }, null, 2)
  );
  fs.writeFileSync(path.join(scopedDir, "worker.js"), "// does not matter for discovery\n");
  // A plain package without a manifest: never a plugin.
  const plainDir = path.join(root, "node_modules", "plain-package");
  fs.mkdirSync(plainDir, { recursive: true });
  fs.writeFileSync(path.join(plainDir, "package.json"), "{}");
  return root;
}

describe("discoverPluginPackageNames", () => {
  afterEach(async () => {
    if (server) await server.stop();
    server = undefined;
    if (dir && fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  });

  it("finds installed plugins without any declaration", () => {
    dir = makeProject();
    const names = discoverPluginPackageNames(dir, []);
    expect(names).toEqual(["@acme/scoped-plugin", "test-helper-plugin"]);
  });

  it("merges declared names with discovered ones, sorted", () => {
    dir = makeProject({ "zz-declared-plugin": "1.0.0" });
    const names = discoverPluginPackageNames(dir, ["zz-declared-plugin"]);
    expect(names).toEqual(["@acme/scoped-plugin", "test-helper-plugin", "zz-declared-plugin"]);
  });

  it("answers the manifest names alone when there is no node_modules", () => {
    dir = makeProject({ "declared-only": "1.0.0" });
    fs.rmSync(path.join(dir, "node_modules"), { recursive: true, force: true });
    const names = discoverPluginPackageNames(dir, ["declared-only"]);
    expect(names).toEqual(["declared-only"]);
  });
});

describe("the dev server: plugin auto-discovery", () => {
  beforeEach(async () => {
    dir = makeProject();
    server = new DevServer();
    port = await server.start(path.join(dir, "src", "index.nv"), 0);
  });

  afterEach(async () => {
    if (server) await server.stop();
    if (dir && fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  });

  it("lists undeclared installed plugins via GET /__nova_api/plugins", async () => {
    const res = await fetch(`http://127.0.0.1:${port}/__nova_api/plugins`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.success).toBe(true);
    const names = body.plugins.map((p: any) => p.name);
    expect(names).toContain("test-helper-plugin");
    expect(names).toContain("@acme/scoped-plugin");
    expect(names).not.toContain("plain-package");
  });

  it("calls an auto-discovered plugin via POST /__nova_api/plugin/call", async () => {
    const res = await fetch(`http://127.0.0.1:${port}/__nova_api/plugin/call`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ package: "test-helper-plugin", operation: "ping", args: {} }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.success).toBe(true);
    expect(body.value).toEqual({ pong: true });
  });

  it("still refuses a plugin that is not installed (404)", async () => {
    const res = await fetch(`http://127.0.0.1:${port}/__nova_api/plugin/call`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ package: "not-installed", operation: "ping", args: {} }),
    });
    expect(res.status).toBe(404);
  });

  it("serves the @nova/plugins framework view derived from the manifests", async () => {
    const res = await fetch(`http://127.0.0.1:${port}/__nova_api/plugins`);
    const body = (await res.json()) as any;
    expect(body.framework).toBeDefined();
    const ids = body.framework.plugins.map((p: any) => p.id);
    expect(ids).toContain("test-helper-plugin");
    const plugin = body.framework.plugins.find((p: any) => p.id === "test-helper-plugin");
    expect(plugin.active).toBe(true);
    expect(plugin.version).toBe("0.0.0");
    expect(plugin.hotReloadChannel).toBeUndefined();
    expect(body.framework.diagnostics).toEqual([]);
  });

  it("bridges the manifest's SDK fields into the framework view", async () => {
    fs.writeFileSync(
      path.join(dir, "node_modules", "test-helper-plugin", "nova.plugin.json"),
      JSON.stringify({ entry: "worker.js", version: "2.5.0", description: " helper ", hotReloadChannel: "assets" })
    );
    const res = await fetch(`http://127.0.0.1:${port}/__nova_api/plugins`);
    const body = (await res.json()) as any;
    const plugin = body.framework.plugins.find((p: any) => p.id === "test-helper-plugin");
    expect(plugin.version).toBe("2.5.0");
    expect(plugin.description).toBe("helper");
    expect(plugin.hotReloadChannel).toBe("assets");
  });
});
