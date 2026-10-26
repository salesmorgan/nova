import { describe, it, expect, afterEach, vi } from "vitest";
import * as path from "node:path";
import { DevServer, PluginHost, NodePluginWorker, capabilityForOperation, PluginPermissionError } from "@nova/web-engine";
import { PERFORMANCE_LIMITS } from "@nova/core";
import { loadPermissions, isGranted } from "@nova/cli";

const FIXTURE = path.join(process.cwd(), "tests", "fixtures", "plugin-project");

let host: PluginHost | undefined;
let server: DevServer | undefined;

afterEach(async () => {
  if (host) await host.close();
  if (server) await server.stop();
  host = undefined;
  server = undefined;
  vi.useRealTimers();
});

function makeHost(granted: boolean, idleTimeoutMs?: number): PluginHost {
  return new PluginHost({
    projectDir: FIXTURE,
    resolveCapability: (packageName, capability) =>
      granted && packageName === "@nova/test-plugin" && capability === "fs:src/index.nv",
    ...(idleTimeoutMs !== undefined ? { workerIdleTimeoutMs: idleTimeoutMs } : {}),
  });
}

describe("the plugin host: the discovery", () => {
  it("finds the installed plugin and what it declares", () => {
    host = makeHost(true);
    const plugins = host.discover(["@nova/test-plugin"]);
    expect(plugins).toHaveLength(1);
    expect(plugins[0].name).toBe("@nova/test-plugin");
    expect(plugins[0].declared.fs).toEqual(["src/index.nv"]);
    expect(plugins[0].declared.network).toEqual(["api.example.com"]);
    expect(plugins[0].apiVersion).toBe(1);
  });

  it("ignores a package that is not installed", () => {
    host = makeHost(true);
    expect(host.discover(["@nova/not-installed"])).toHaveLength(0);
  });
});

describe("the plugin host: the capability check", () => {
  it("knows which capability an operation needs", () => {
    expect(capabilityForOperation("fs.read", { path: "src/index.nv" })).toBe("fs:src/index.nv");
    expect(capabilityForOperation("network.fetch", { url: "https://api.example.com/x" })).toBe(
      "network:api.example.com"
    );
    expect(capabilityForOperation("log", { message: "hi" })).toBeNull();
  });

  it("runs the plugin in a worker and answers its call", async () => {
    host = makeHost(true);
    const plugin = host.discover(["@nova/test-plugin"])[0];
    const value = await host.call(plugin, "readTheSource", {});
    expect(String(value)).toContain("The plugin project");
  });

  it("reaps an idle worker and respawns it transparently (GAP-RT-01)", async () => {
    host = makeHost(true, 30);
    const plugin = host.discover(["@nova/test-plugin"])[0];
    expect(await host.call(plugin, "readTheSource", {})).toBeTruthy();

    // The worker goes away once it has idled past the timeout.
    await new Promise((resolve) => setTimeout(resolve, 80));
    await expect(host.call(plugin, "readTheSource", {})).resolves.toContain("The plugin project");
    await host.close();
  });

  it("keeps the plugin budget constant in the single place", async () => {
    expect(PERFORMANCE_LIMITS.pluginWorkerIdleTimeoutMs).toBeGreaterThan(0);
    host = makeHost(true, PERFORMANCE_LIMITS.pluginWorkerIdleTimeoutMs);
    const plugin = host.discover(["@nova/test-plugin"])[0];
    // Nothing was reaped yet: the budget is minutes, not milliseconds.
    expect(await host.call(plugin, "readTheSource", {})).toBeTruthy();
  });

  it("serves calls across multiple reap cycles", async () => {
    host = makeHost(true, 30);
    const plugin = host.discover(["@nova/test-plugin"])[0];
    for (let round = 0; round < 3; round++) {
      expect(await host.call(plugin, "readTheSource", {})).toContain("The plugin project");
      // Idle long enough for the reaper to stop the worker between rounds.
      await new Promise((resolve) => setTimeout(resolve, 80));
    }
  });

  it("refuses a call the project has not approved", async () => {
    host = makeHost(false);
    const plugin = host.discover(["@nova/test-plugin"])[0];
    await expect(host.call(plugin, "readTheSource", {})).rejects.toThrow(/has not approved/);

    // The refusal is a diagnostic, not a silent error.
    const diagnostics = host.getDiagnostics();
    expect(diagnostics.length).toBeGreaterThan(0);
    expect(diagnostics[0].code).toBe("NOVA-EXT-8002");
    expect(diagnostics[0].severity).toBe("error");
  });

  it("refuses a network call the project has not approved", async () => {
    host = makeHost(true);
    const plugin = host.discover(["@nova/test-plugin"])[0];
    await expect(host.call(plugin, "fetchRemote", {})).rejects.toThrow(/has not approved/);
  });

  it("refuses a read outside the project, whatever the grant says", async () => {
    host = new PluginHost({
      projectDir: FIXTURE,
      resolveCapability: () => true,
    });
    const plugin = host.discover(["@nova/test-plugin"])[0];
    await expect(
      host.callHost(plugin, "fs.read", { path: "../../../etc/passwd" })
    ).rejects.toBeInstanceOf(PluginPermissionError);
  });

  it("refuses an operation that is not a host operation", async () => {
    host = makeHost(true);
    const plugin = host.discover(["@nova/test-plugin"])[0];
    await expect(host.callHost(plugin, "rm.rf", { path: "/" })).rejects.toThrow(
      /is not a host operation/
    );
  });

  it("refuses a plugin that speaks another API version", async () => {
    host = makeHost(true);
    const plugin = { ...host.discover(["@nova/test-plugin"])[0], apiVersion: 99 };
    await expect(host.call(plugin, "readTheSource", {})).rejects.toThrow(/plugin API/);
  });
});

describe("the plugin host: the permission store", () => {
  it("the fixture's grant is read from nova.toml", () => {
    const store = loadPermissions(FIXTURE);
    expect(isGranted(store, "@nova/test-plugin", "fs:src/index.nv")).toBe(true);
    expect(isGranted(store, "@nova/test-plugin", "network:api.example.com")).toBe(false);
  });
});

describe("the Studio API: the plugins", () => {
  it("lists the plugins and what they declare", async () => {
    server = new DevServer();
    const port = await server.start(FIXTURE, 0);
    const res = await fetch(`http://127.0.0.1:${port}/__nova_api/plugins`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.success).toBe(true);
    expect(body.plugins).toHaveLength(1);
    expect(body.plugins[0].name).toBe("@nova/test-plugin");
    expect(body.plugins[0].declared.fs).toEqual(["src/index.nv"]);
  });

  it("calls a plugin and answers with its value", async () => {
    const permissions = loadPermissions(FIXTURE);
    server = new DevServer();
    const port = await server.start(FIXTURE, 0, "127.0.0.1", {
      resolveCapability: (packageName, capability) =>
        isGranted(permissions, packageName, capability),
    });
    const res = await fetch(`http://127.0.0.1:${port}/__nova_api/plugin/call`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ package: "@nova/test-plugin", operation: "readTheSource" }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.success).toBe(true);
    expect(String(body.value)).toContain("The plugin project");
  });

  it("answers 403 when the capability was not approved", async () => {
    server = new DevServer();
    const port = await server.start(FIXTURE, 0, "127.0.0.1", {
      resolveCapability: () => false,
    });
    const res = await fetch(`http://127.0.0.1:${port}/__nova_api/plugin/call`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ package: "@nova/test-plugin", operation: "readTheSource" }),
    });
    expect(res.status).toBe(403);
    const body = (await res.json()) as any;
    expect(body.success).toBe(false);
    expect(body.denied).toBe(true);
    expect(body.diagnostics[0].code).toBe("NOVA-EXT-8002");
  });

  it("answers 404 for a plugin that is not installed", async () => {
    server = new DevServer();
    const port = await server.start(FIXTURE, 0);
    const res = await fetch(`http://127.0.0.1:${port}/__nova_api/plugin/call`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ package: "@nova/nope", operation: "x" }),
    });
    expect(res.status).toBe(404);
  });
});
