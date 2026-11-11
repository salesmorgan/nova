import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { DevServer } from "@nova/web-engine";
import * as assetTracker from "../packages/plugins/src/example/asset-tracker-plugin";

let dir = "";
let server: DevServer;
let port = 0;

beforeEach(async () => {
  dir = path.join(
    process.cwd(),
    `tmp-plugin-runtime-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
  );
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "nova.project.json"),
    JSON.stringify({ name: "PluginRuntime", version: "0.1.0", schemaVersion: 1, entry: "src/index.nv" })
  );
  fs.writeFileSync(path.join(dir, "src", "index.nv"), 'component App { render { view { text(content: "hi") } } }');
  server = new DevServer();
  port = await server.start(path.join(dir, "src", "index.nv"), 0);
});

afterEach(async () => {
  await server.stop();
  if (dir && fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  assetTracker.getTrackedAssets().clear();
});

describe("the asset pipeline feeds the example plugins", () => {
  it("an import through the DevServer reaches the asset tracker", async () => {
    const res = await fetch(`http://127.0.0.1:${port}/__nova_api/assets/import`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "tracked.png", dataBase64: Buffer.from("png-bytes").toString("base64") }),
    });
    expect(res.status).toBe(200);
    const imported = (await res.json()) as any;

    const event = assetTracker.getTrackedAssets().get(imported.asset.path);
    expect(event).toEqual({ action: "import", timestamp: expect.any(Number) });

    const removeRes = await fetch(`http://127.0.0.1:${port}/__nova_api/assets/remove`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: "assets/tracked.png" }),
    });
    expect(removeRes.status).toBe(200);
    expect(assetTracker.getTrackedAssets().has("assets/tracked.png")).toBe(false);
  });
});
