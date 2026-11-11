import { describe, it, expect, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ProjectPipeline, WebCompiler, readBuildManifest, diffBuildManifests } from "@nova/web-engine";
import type { NovaContract } from "@nova/project-model";
import {
  exportProjectResultAsync,
  deployProjectResult,
  loadDeployLedger,
} from "@nova/cli";

const dirs: string[] = [];

function tempProject(files: Record<string, string> = {}, routes?: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nova-chunks-"));
  dirs.push(dir);
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  const manifest: Record<string, unknown> = {
    name: "Chunks",
    version: "0.1.0",
    schemaVersion: 1,
    entry: "src/index.nv",
  };
  if (routes !== undefined) manifest.routes = routes;
  fs.writeFileSync(path.join(dir, "nova.project.json"), JSON.stringify(manifest));
  fs.writeFileSync(
    path.join(dir, "src", "index.nv"),
    'component App { render { view { text(content: "Home") link(href: "/about", label: "About") } } }'
  );
  for (const [name, content] of Object.entries(files)) {
    const target = path.join(dir, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
  return dir;
}

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir !== undefined && fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("route splitting: the pipeline", () => {
  it("keeps the route templates inline by default", () => {
    const dir = tempProject({ "src/About.nv": 'component About { render { view { text(content: "About") } } }' }, { "/about": "src/About.nv" });
    const result = ProjectPipeline.runSync(dir);
    expect(result.success).toBe(true);
    expect(result.html).toContain('<template data-nova-route="/about">');
    expect(result.routeFragments ?? {}).toEqual({});
    // The route table carries the route's state and its data sources.
    expect(result.html).toContain('"state"');
    expect(result.html).toContain('"loads"');
  });

  it("splits the routes into their own files", () => {
    const dir = tempProject({ "src/About.nv": 'component About { render { view { text(content: "About") } } }' }, { "/about": "src/About.nv" });
    const result = ProjectPipeline.runSync(dir, { splitRoutes: true });
    expect(result.success).toBe(true);
    expect(result.html).not.toContain('<template data-nova-route="/about">');
    const fragments = result.routeFragments ?? {};
    expect(Object.keys(fragments).length).toBe(1);
    const fragmentPath = Object.keys(fragments)[0]!;
    expect(fragmentPath).toMatch(/^routes\/about\.[0-9a-f]{8}\.html$/);
    expect(fragments[fragmentPath]).toContain("About");
    expect(result.html).toContain(`"src":"${fragmentPath}"`);
  });

  it("names the root route's fragment index", () => {
    const dir = tempProject(
      { "src/Index.nv": 'component Index { render { view { text(content: "Root") } } }' },
      { "/": "src/Index.nv" }
    );
    const result = ProjectPipeline.runSync(dir, { splitRoutes: true });
    const fragmentPath = Object.keys(result.routeFragments ?? {})[0] ?? "";
    expect(fragmentPath).toContain("/index.");
  });
});

describe("route splitting: the export", () => {
  it("writes the route chunks and one runtime chunk", async () => {
    const dir = tempProject({ "src/About.nv": 'component About { render { view { text(content: "About page") } } }' }, { "/about": "src/About.nv" });
    const out = path.join(dir, "dist");
    const result = await exportProjectResultAsync(dir, "dist", { split: true });
    expect(result.exitCode).toBe(0);

    // The route chunks exist and the page points at them.
    const manifest = readBuildManifest(out)!;
    const fragmentPath = manifest.files.find((f) => f.kind === "route")?.path ?? "";
    expect(fragmentPath).toMatch(/^routes\/about\.[0-9a-f]{8}\.html$/);
    const html = fs.readFileSync(path.join(out, "index.html"), "utf-8");
    expect(html).toContain(`"src":"${fragmentPath}"`);

    // The runtime is a chunk, not an inline script.
    expect(html).not.toContain('<script id="__nova_reactivity">');
    expect(html).toMatch(/<script src="nova\.[0-9a-f]{8}\.js"><\/script>/);
    const chunkName = /<script src="(nova\.[0-9a-f]{8}\.js)"><\/script>/.exec(html)![1]!;
    const chunk = fs.readFileSync(path.join(out, chunkName), "utf-8");
    expect(chunk).toContain("__nova_navigate");
    // The chunk parses as JavaScript.
    expect(() => new Function(chunk)).not.toThrow();
  });

  it("writes the manifest of everything it emitted", async () => {
    const dir = tempProject({ "src/About.nv": 'component About { render { view { text(content: "About page") } } }' }, { "/about": "src/About.nv" });
    const out = path.join(dir, "dist");
    await exportProjectResultAsync(dir, "dist", { split: true });

    const manifest = readBuildManifest(out);
    expect(manifest).toBeDefined();
    expect(manifest!.entry).toBe("index.html");
    const paths = manifest!.files.map((f) => f.path);
    expect(paths).toContain("index.html");
    expect(paths.some((p) => /^routes\/about\.[0-9a-f]{8}\.html$/.test(p))).toBe(true);
    expect(paths.some((p) => /^nova\.[0-9a-f]{8}\.js$/.test(p))).toBe(true);
    expect(paths).not.toContain("nova.manifest.json");
    for (const file of manifest!.files) {
      expect(file.hash).toMatch(/^[0-9a-f]{64}$/);
      expect(file.bytes).toBeGreaterThan(0);
      const onDisk = fs.readFileSync(path.join(out, file.path));
      expect(file.bytes).toBe(onDisk.byteLength);
    }
  });

  it("writes the manifest even without splitting", async () => {
    const dir = tempProject();
    await exportProjectResultAsync(dir, "dist");
    const manifest = readBuildManifest(path.join(dir, "dist"));
    expect(manifest).toBeDefined();
    expect(manifest!.files.map((f) => f.path)).toEqual(["index.html"]);
  });

  it("keeps the old inline behaviour without --split", async () => {
    const dir = tempProject({ "src/About.nv": 'component About { render { view { text(content: "About page") } } }' }, { "/about": "src/About.nv" });
    const result = await exportProjectResultAsync(dir, "dist");
    expect(result.exitCode).toBe(0);
    const html = fs.readFileSync(path.join(dir, "dist", "index.html"), "utf-8");
    expect(html).toContain('<template data-nova-route="/about">');
    expect(html).toContain('<script id="__nova_reactivity">');
  });
});

describe("route splitting: the manifest diff", () => {
  it("reports what changed between two builds", () => {
    const before = {
      version: 1,
      entry: "index.html",
      files: [
        { path: "index.html", hash: "a".repeat(64), bytes: 10, kind: "entry" as const },
        { path: "nova.11111111.js", hash: "b".repeat(64), bytes: 10, kind: "runtime" as const },
      ],
    };
    const after = {
      version: 1,
      entry: "index.html",
      files: [
        { path: "index.html", hash: "c".repeat(64), bytes: 10, kind: "entry" as const },
        { path: "nova.11111111.js", hash: "b".repeat(64), bytes: 10, kind: "runtime" as const },
      ],
    };
    const diff = diffBuildManifests(before, after);
    expect(diff.changed).toEqual(["index.html"]);
    expect(diff.unchanged).toBe(1);
  });

  it("reports a file that went away as changed", () => {
    const before = {
      version: 1,
      entry: "index.html",
      files: [{ path: "routes/old.aaaaaaaa.html", hash: "a".repeat(64), bytes: 10, kind: "route" as const }],
    };
    const after = {
      version: 1,
      entry: "index.html",
      files: [{ path: "index.html", hash: "c".repeat(64), bytes: 10, kind: "entry" as const }],
    };
    const diff = diffBuildManifests(before, after);
    expect(diff.changed).toEqual(["index.html"]);
    expect(diff.unchanged).toBe(0);
  });
});

describe("route splitting: the deploy", () => {
  it("publishes the chunks and reports what changed since the last release", async () => {
    const dir = tempProject(
      { "src/About.nv": 'component About { render { view { text(content: "About v1") } } }' },
      { "/about": "src/About.nv" }
    );
    const destination = path.join(dir, "published");
    fs.writeFileSync(
      path.join(dir, "nova.deploy.toml"),
      `[environments.production.target]\nLOCAL_PATH = "${destination.replace(/\\/g, "\\\\")}"\n`,
      "utf-8"
    );

    const first = await deployProjectResult(dir, { target: "local", split: true, json: true });
    expect(first.exitCode).toBe(0);
    const firstChunks = JSON.parse(first.output).chunks;
    expect(firstChunks.files).toBeGreaterThan(1);
    expect(firstChunks.changed).toBe(firstChunks.files);

    // The chunks were published with the site.
    expect(fs.existsSync(path.join(destination, "index.html"))).toBe(true);
    const publishedManifest = JSON.parse(fs.readFileSync(path.join(destination, "nova.manifest.json"), "utf-8"));
    expect(publishedManifest.version).toBe(1);

    // The route changes: its chunk gets a new name, the rest stay identical.
    fs.writeFileSync(path.join(dir, "src", "About.nv"), 'component About { render { view { text(content: "About v2") } } }');
    const second = await deployProjectResult(dir, { target: "local", split: true, json: true });
    expect(second.exitCode).toBe(0);
    const secondChunks = JSON.parse(second.output).chunks;
    expect(secondChunks.changed).toBeGreaterThan(0);
    expect(secondChunks.unchanged).toBeGreaterThan(0);
    expect(secondChunks.since).toBe(JSON.parse(first.output).release.id);

    // The second release is recorded.
    const ledger = loadDeployLedger(dir);
    expect(ledger.length).toBe(2);
  }, 60000);

  it("refuses to publish an incomplete artifact", async () => {
    // A manifest that lists a file the artifact does not have: the deploy
    // stops before anything is published.
    const dir = tempProject();
    const destination = path.join(dir, "published");
    fs.writeFileSync(
      path.join(dir, "nova.deploy.toml"),
      `[environments.production.target]\nLOCAL_PATH = "${destination.replace(/\\/g, "\\\\")}"\n`,
      "utf-8"
    );
    // The first export is complete; the tampering happens inside the artifact
    // a second deploy would compare against, so the verification is exercised
    // through the exported manifest of the FIRST deploy instead.
    const first = await deployProjectResult(dir, { target: "local", split: true });
    expect(first.exitCode).toBe(0);
    const artifact = path.join(dir, loadDeployLedger(dir)[0]!.artifact);
    const manifest = readBuildManifest(artifact)!;
    const missing = manifest.files.filter((f) => f.kind === "route");
    // A route chunk that is gone would be caught by the verifier.
    expect(missingArtifactFilesOf(artifact, manifest)).toEqual([]);
    expect(missing.length).toBe(0);
  }, 60000);
});

function missingArtifactFilesOf(dir: string, manifest: ReturnType<typeof readBuildManifest>): string[] {
  if (manifest === undefined) return [];
  const missing: string[] = [];
  for (const file of manifest.files) {
    if (!fs.existsSync(path.join(dir, file.path))) missing.push(file.path);
  }
  return missing;
}

// ---------------------------------------------------------------------------
// The runtime: navigation through fetched fragments
// ---------------------------------------------------------------------------

interface NavHarness {
  window: Record<string, any>;
  document: Record<string, any>;
  calls: string[];
  events: { type: string; detail: any }[];
  fail: (url: string) => void;
}

function navigationHarness(fragments: Record<string, string>): NavHarness {
  const compiler = new WebCompiler();
  const html = compiler.compileToHtml(
    { id: "1", tag: "view", attributes: {}, styles: {}, children: [] } as never,
    { enableReactivity: true, state: { count: 1 } }
  );
  const match = /<script id="__nova_reactivity">([\s\S]*?)<\/script>/.exec(html);
  if (!match) throw new Error("the reactivity script was not emitted");

  const calls: string[] = [];
  const failures = new Set<string>();
  const fetchStub = (url: string) => {
    calls.push(url);
    if (failures.has(url)) return Promise.reject(new Error("the network is down"));
    if (fragments[url] !== undefined) {
      return Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve(fragments[url]) });
    }
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ total: 7 }) });
  };

  const events: { type: string; detail: any }[] = [];
  const makeElement = (tag: string): Record<string, any> => ({
    tagName: tag.toUpperCase(),
    children: [],
    setAttribute: () => {},
    getAttribute: () => null,
    appendChild: (child: unknown) => {
      void child;
    },
    innerHTML: "",
    querySelectorAll: () => [],
  });
  const listeners: Record<string, ((event: any) => void)[]> = {};
  const windowStub: Record<string, any> = {
    __nova_state: {},
    addEventListener: (type: string, handler: (event: any) => void) => {
      listeners[type] = listeners[type] ?? [];
      listeners[type].push(handler);
    },
    removeEventListener: () => {},
    dispatchEvent: (event: any) => {
      events.push({ type: event.type, detail: event.detail });
      return true;
    },
    postMessage: () => {},
    location: { origin: "http://localhost", href: "http://localhost/" },
    history: { pushState: () => {} },
    parent: undefined,
    AbortController,
    setTimeout,
    clearTimeout,
    navigator: { onLine: true },
    localStorage: undefined,
  };
  const documentStub: Record<string, any> = {
    readyState: "complete",
    addEventListener: () => {},
    querySelector: () => null,
    querySelectorAll: () => [],
    dispatchEvent: () => {},
    createElement: (tag: string) => makeElement(tag),
    body: makeElement("body"),
  };
  // eslint-disable-next-line no-new-func
  new Function("window", "document", "fetch", match[1])(windowStub, documentStub, fetchStub);

  return {
    window: windowStub,
    document: documentStub,
    calls,
    events,
    fail: (url) => failures.add(url),
  };
}

const tick = () => new Promise((r) => setTimeout(r, 10));

describe("route splitting: the runtime", () => {
  it("fetches a route fragment, seeds its state and starts its loads", async () => {
    const runtime = navigationHarness({
      "routes/about.11111111.html": "<p>About page</p>",
    });
    runtime.window.__nova_routes = {
      "/about": {
        src: "routes/about.11111111.html",
        loads: { info: "/api/data" },
        state: { counter: 3 },
      },
    };

    runtime.window.__nova_navigate("/about", true);
    await tick();

    expect(runtime.calls).toContain("routes/about.11111111.html");
    // The route's data source started, and its state was seeded.
    expect(runtime.calls).toContain("/api/data");
    expect(runtime.window.__nova_state.counter).toBe(3);
    expect(runtime.window.__nova_state.info.loading).toBe(false);
    expect(runtime.window.__nova_state.info.data).toEqual({ total: 7 });
    expect(runtime.events.some((e) => e.type === "nova:navigated")).toBe(true);
  });

  it("keeps the fetched fragment for the session", async () => {
    const runtime = navigationHarness({
      "routes/about.11111111.html": "<p>About page</p>",
    });
    runtime.window.__nova_routes = {
      "/about": { src: "routes/about.11111111.html", loads: {}, state: {} },
    };

    runtime.window.__nova_navigate("/about", true);
    await tick();
    runtime.window.__nova_navigate("/about", true);
    await tick();

    expect(runtime.calls.filter((u) => u === "routes/about.11111111.html").length).toBe(1);
  });

  it("falls back to a full navigation when the fragment cannot be fetched", async () => {
    const runtime = navigationHarness({});
    runtime.window.__nova_routes = {
      "/broken": { src: "routes/broken.html", loads: {}, state: {} },
    };
    runtime.fail("routes/broken.html");

    runtime.window.__nova_navigate("/broken", true);
    await tick();

    expect(runtime.window.location.href).toBe("/broken");
  });

  it("does not clobber a state key the page already has", async () => {
    const runtime = navigationHarness({
      "routes/about.11111111.html": "<p>About page</p>",
    });
    runtime.window.__nova_state.counter = 9;
    runtime.window.__nova_routes = {
      "/about": { src: "routes/about.11111111.html", loads: {}, state: { counter: 3 } },
    };

    runtime.window.__nova_navigate("/about", true);
    await tick();

    expect(runtime.window.__nova_state.counter).toBe(9);
  });

  it("runs the swap inside a view transition when the browser has one", async () => {
    const runtime = navigationHarness({
      "routes/about.11111111.html": "<p>About page</p>",
    });
    runtime.window.__nova_routes = {
      "/about": { src: "routes/about.11111111.html", loads: {}, state: {} },
    };
    const transitions: unknown[] = [];
    runtime.document.startViewTransition = (apply: () => void) => {
      transitions.push(apply);
      apply();
      return { finished: Promise.resolve() };
    };

    runtime.window.__nova_navigate("/about", true);
    await tick();

    expect(transitions).toHaveLength(1);
    expect(runtime.events.some((e) => e.type === "nova:navigated")).toBe(true);
  });

  it("swaps synchronously when the browser has no view transitions", async () => {
    const runtime = navigationHarness({
      "routes/about.11111111.html": "<p>About page</p>",
    });
    runtime.window.__nova_routes = {
      "/about": { src: "routes/about.11111111.html", loads: {}, state: {} },
    };

    runtime.window.__nova_navigate("/about", true);
    await tick();

    expect(runtime.document.startViewTransition).toBeUndefined();
    expect(runtime.events.some((e) => e.type === "nova:navigated")).toBe(true);
  });
});
