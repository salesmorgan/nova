import * as fs from "node:fs";
import * as path from "node:path";
import * as http from "node:http";
import { describe, it, expect, afterEach } from "vitest";
import { DevServer } from "@nova/web-engine";

const createdDirs: string[] = [];
const activeServers: DevServer[] = [];

function tmpProject(): string {
  const dir = path.join(
    process.cwd(),
    `hot-reload-${Date.now()}-${Math.random().toString(36).slice(2)}`
  );
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "nova.project.json"),
    JSON.stringify({ name: "HotApp", version: "0.1.0", schemaVersion: 1, entry: "src/App.nv" }),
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

async function startServer(): Promise<{ server: DevServer; port: number; base: string }> {
  const dir = tmpProject();
  const server = new DevServer();
  activeServers.push(server);
  const port = await server.start(dir, 0);
  return { server, port, base: `http://127.0.0.1:${port}` };
}

function extractScript(html: string, id: string): string | undefined {
  const re = new RegExp(`<script id="${id}">([\\s\\S]*?)</script>`);
  const m = re.exec(html);
  return m ? m[1] : undefined;
}

function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      if (predicate()) return resolve();
      if (Date.now() - started > timeoutMs) return reject(new Error("timed out"));
      setTimeout(tick, 20);
    };
    tick();
  });
}

describe("hot reload (in-place patch)", () => {
  it("serves the hot-patch client instead of an unconditional full reload", async () => {
    const { base } = await startServer();
    const html = await (await fetch(`${base}/`)).text();

    expect(html).toContain('id="__nova_live_reload"');
    expect(html).toContain("function hotPatch");
    expect(html).toContain("function morphNode");
    expect(html).toContain("function morphChildren");
    expect(html).toContain("nova:repatch");
    expect(html).toContain("saveState");
    expect(html).toContain("restoreState");

    // The SSE handler must trigger the in-place patch, not a reload.
    expect(html).toMatch(/event\.data === 'reload'\)\s*hotPatch\(\)/);

    // Full reload remains an error fallback (the SSE hot patch failing) and
    // the Studio-requested reload via the bridge: exactly two intentional
    // occurrences, never a blanket reload in the SSE data path.
    const reloadCount = (html.match(/window\.location\.reload\(\)/g) || []).length;
    expect(reloadCount).toBe(2);
  });

  it("emits syntactically valid client scripts", async () => {
    const { base } = await startServer();
    const html = await (await fetch(`${base}/`)).text();

    const liveReload = extractScript(html, "__nova_live_reload");
    expect(liveReload).toBeTruthy();
    expect(() => new Function(liveReload!)).not.toThrow();

    const bridge = extractScript(html, "__nova_studio_bridge");
    expect(bridge).toBeTruthy();
    expect(bridge).toContain("nova:repatch");
    expect(() => new Function(bridge!)).not.toThrow();
  });

  it("broadcasts a reload signal over SSE when the project changes", async () => {
    const { port, base } = await startServer();

    const res = await new Promise<http.IncomingMessage>((resolve, reject) => {
      const req = http.get({ host: "127.0.0.1", port, path: "/__nova_live" }, (r) => resolve(r));
      req.on("error", reject);
    });
    let buffer = "";
    res.setEncoding("utf-8");
    res.on("data", (chunk) => {
      buffer += chunk;
    });

    await waitFor(() => buffer.includes("connected"));

    const projData = await (await fetch(`${base}/__nova_api/project`)).json();
    const rootId = projData.document.id;

    await fetch(`${base}/__nova_api/operation`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "set_style", targetId: rootId, property: "padding", value: "12px" }),
    });

    await waitFor(() => buffer.includes("data: reload"));
    res.destroy();
  });
});
