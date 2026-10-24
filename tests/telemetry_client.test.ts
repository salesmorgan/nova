import * as fs from "node:fs";
import * as path from "node:path";
import { describe, it, expect, afterEach } from "vitest";
import { DevServer } from "@nova/web-engine";

const createdDirs: string[] = [];
const activeServers: DevServer[] = [];

function tmpProject(): string {
  const dir = path.join(
    process.cwd(),
    `telemetry-client-${Date.now()}-${Math.random().toString(36).slice(2)}`
  );
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "nova.project.json"),
    JSON.stringify({ name: "TelApp", version: "0.1.0", schemaVersion: 1, entry: "src/App.nv" }),
    "utf-8"
  );
  fs.writeFileSync(
    path.join(dir, "src", "App.nv"),
    `component App { state count = 0 render { view(class: "root") { text(content: "Hello {count}") } } }`,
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

async function startServer(): Promise<{ server: DevServer; port: number; base: string }> {
  const dir = tmpProject();
  const server = new DevServer();
  activeServers.push(server);
  const port = await server.start(dir, 0);
  return { server, port, base: `http://127.0.0.1:${port}` };
}

function extractReactivity(html: string): string | undefined {
  const re = /<script id="__nova_reactivity">([\s\S]*?)<\/script>/;
  const m = re.exec(html);
  return m ? m[1] : undefined;
}

describe("client telemetry forwarder (F-65)", () => {
  it("ships the __novaTelemetry ring buffer and event listeners in the runtime", async () => {
    const { base } = await startServer();
    const html = await (await fetch(`${base}/`)).text();

    const script = extractReactivity(html);
    expect(script).toBeTruthy();
    expect(script).toContain("window.__novaTelemetry");
    expect(script).toContain("onEvent");
    for (const name of [
      "nova:state-changed",
      "nova:form-result",
      "nova:runtime-error",
      "nova:action",
      "nova:invalidated",
      "nova:stream-error",
    ]) {
      expect(script).toContain(`'${name}'`);
    }
    // The error hook only mirrors the two error names.
    expect(script).toContain("__novaOnError");
    expect(script).toContain("window.__novaOnError(entry)");
    expect(script!.match(/__novaOnError/g)?.length).toBeGreaterThanOrEqual(2);
  }, 30000);

  it("parses as syntactically valid runtime JS", async () => {
    const { base } = await startServer();
    const html = await (await fetch(`${base}/`)).text();

    const script = extractReactivity(html);
    expect(script).toBeTruthy();
    expect(() => new Function(script!)).not.toThrow();
  }, 30000);
});
