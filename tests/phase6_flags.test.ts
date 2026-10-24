import * as fs from "node:fs";
import * as path from "node:path";
import { describe, it, expect, afterEach } from "vitest";
import { DevServer, novaEnvScript, FLAG_RUNTIME_SCRIPT, ANALYTICS_RUNTIME_SCRIPT } from "@nova/web-engine";

const createdDirs: string[] = [];
const activeServers: DevServer[] = [];

function tmpProject(): string {
  const dir = path.join(
    process.cwd(),
    `flags-${Date.now()}-${Math.random().toString(36).slice(2)}`
  );
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "nova.project.json"),
    JSON.stringify({ name: "FlagsApp", version: "0.1.0", schemaVersion: 1, entry: "src/App.nv" }),
    "utf-8"
  );
  fs.writeFileSync(
    path.join(dir, "src", "App.nv"),
    `component App { render { view(class: "root") { text(content: "Hello") } } }`,
    "utf-8"
  );
  createdDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const server of activeServers.splice(0)) {
    try {
      await server.stop();
    } catch {
      // ignore
    }
  }
  for (const dir of createdDirs.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

describe("novaEnvScript (F-64)", () => {
  it("serializes the environment name and the variables", () => {
    const script = novaEnvScript("staging", { FEATURE_X: "on" });
    expect(script).toContain("window.__NOVA_ENV__=");
    expect(script).toContain('"environment":"staging"');
    expect(script).toContain('"FEATURE_X":"on"');
  });

  it("escapes a script-closing sequence inside a variable value", () => {
    const script = novaEnvScript("staging", { PAYLOAD: "</head><script>alert(1)</script>" });
    // The payload itself escapes '<', so the injected data cannot close the
    // head (or the wrapper script) early; only the wrapper keeps its tags.
    expect(script).not.toContain("</head>");
    expect(script).toContain("\\u003c");
  });
});

describe("flag and analytics runtime scripts", () => {
  it("define the getFlag API and the consent gate", () => {
    expect(FLAG_RUNTIME_SCRIPT).toContain('id="__nova_flags_runtime"');
    expect(FLAG_RUNTIME_SCRIPT).toContain("window.getFlag = function");
    expect(FLAG_RUNTIME_SCRIPT).toContain("window.isFlagOn = function");
    expect(FLAG_RUNTIME_SCRIPT).toContain("window.__novaFlags = function");
    expect(ANALYTICS_RUNTIME_SCRIPT).toContain('id="__nova_analytics_runtime"');
    expect(ANALYTICS_RUNTIME_SCRIPT).toContain("window.novaSetAnalyticsConsent = function");
    expect(ANALYTICS_RUNTIME_SCRIPT).toContain("window.novaTrack = function");
  });
});

describe("DevServer injects the deploy environment into served pages (F-64)", () => {
  it("serves pages with window.__NOVA_ENV__ when a deploy env is set", async () => {
    const dir = tmpProject();
    const server = new DevServer();
    activeServers.push(server);
    server.setDeployEnvironment("staging", { NEW_CHECKOUT: "true", API_URL: "https://st.example.com" });
    const port = await server.start(dir, 0);
    const base = `http://127.0.0.1:${port}`;

    const res = await fetch(`${base}/`);
    const html = await res.text();
    expect(html).toContain("window.__NOVA_ENV__=");
    expect(html).toContain('"environment":"staging"');
    expect(html).toContain('"NEW_CHECKOUT":"true"');

    // Idempotent: a page fetched twice is not double-injected.
    const second = await (await fetch(`${base}/`)).text();
    expect(second.split("window.__NOVA_ENV__=").length - 1).toBe(1);
  }, 30000);

  it("serves pages without an env script when none is set", async () => {
    const dir = tmpProject();
    const server = new DevServer();
    activeServers.push(server);
    const port = await server.start(dir, 0);
    const html = await (await fetch(`http://127.0.0.1:${port}/`)).text();
    // The flag reader runtime is present, reading the (empty) env; no env
    // script itself is injected.
    expect(html).not.toContain("window.__NOVA_ENV__=");
    expect(html).toContain("__nova_flags_runtime");
  }, 30000);

  it("serves pages with the analytics runtime present", async () => {
    const dir = tmpProject();
    const server = new DevServer();
    activeServers.push(server);
    const port = await server.start(dir, 0);
    const html = await (await fetch(`http://127.0.0.1:${port}/`)).text();
    expect(html).toContain("__nova_analytics_runtime");
    expect(html).toContain("novaSetAnalyticsConsent");
  }, 30000);
});
