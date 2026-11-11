import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import * as net from "node:net";
import * as http from "node:http";
import { Parser, Tokenizer, printNovaComponent } from "@nova/language";
import { WebCompiler, renderStudioHtml, novaFontCatalog, STUDIO_COMPONENT_LIBRARY } from "@nova/web-engine";
import * as crypto from "node:crypto";
import { computeTextHash } from "@nova/diagnostics";
import type { ElementNode } from "@nova/project-model";

/** The Rust kernel crate (the parity CLI binary). */
const CRATE = path.resolve("packages/language-kernel-rs");
const EXE = path.join(
  CRATE,
  "target",
  "debug",
  process.platform === "win32" ? "nova-language-kernel.exe" : "nova-language-kernel"
);
const kernelReady = fs.existsSync(EXE);

/** The document-wrap corpus: sources the standalone dev server previews,
 * compiled by both ecosystems through the FULL `compileToHtml` shell (the
 * `wrapHtml` port). The TS options mirror the native server: live reload and
 * the studio bridge on, everything else default (dark theme, no manifest
 * tokens, no scripts/fonts/motion/replay). */
function corpus(): {
  name: string;
  source: string;
  live?: boolean;
  studio?: boolean;
  title?: string;
  options?: Record<string, unknown>;
}[] {
  return [
    { name: "minimal view", source: 'component App { render { view { text(content: "Hello") } } }' },
    { name: "no live reload", source: 'component App { render { view { text(content: "x") } } }', live: false },
    { name: "no studio bridge", source: 'component App { render { view { text(content: "x") } } }', studio: false },
    { name: "neither runtime", source: 'component App { render { view { text(content: "x") } } }', live: false, studio: false },
    {
      name: "dialog triggers its runtime",
      source: 'component App { render { dialog(id: "d1", title: "Hi", open: "true") { text(content: "body") } } }',
    },
    {
      name: "component kit page",
      source:
        'component App { render { view { card(title: "T", subtitle: "S", footer: "F") { field(label: "Email", help: "h", for: "email") { input(type: "email") } } stat(label: "L", value: "9") badge(tone: "danger", text: "err") } } }',
    },
    {
      name: "styles inline + escape",
      source:
        'component App { render { view(style_color: "red") { text(content: "a<b & c") link(href: "/docs", content: "Docs") } } }',
    },
    {
      name: "title with html metachars",
      source: 'component App { render { view { text(content: "t") } } }',
      title: '<"App" & \'x\'>',
    },
    {
      name: "widget triggers islands runtime",
      source:
        'component App { render { view { widget(src: "src/islands/gui.ts", hydration: "idle") } } }',
    },
    {
      name: "interpolation in document",
      source: 'component App { render { view { text(content: "Hello {name}!") } } }',
    },

    // --- reactivity: stores/state/contract over the full shell ---
    {
      name: "store with initial value",
      source: 'component App { render { view { text(content: "{count}") } } }',
      options: { stores: { count: { value: 5 } } },
    },
    {
      name: "loading store keeps the fetch shape",
      source: 'component App { render { view { text(content: "{orders}") } } }',
      options: { stores: { orders: { load: "/api/orders" } } },
    },
    {
      name: "stores + state merged in page scope",
      source: 'component App { render { view { text(content: "{count} for {user}") } } }',
      options: { stores: { count: { value: 5 } }, state: { user: "Ada" } },
    },
    {
      name: "state alone triggers reactivity",
      source: 'component App { render { view { text(content: "hi {user}") } } }',
      options: { state: { user: "Ada" } },
    },
    {
      name: "contract + loads + realtime embed as null-safe JSON",
      source: 'component App { render { view { text(content: "x") } } }',
      options: {
        stores: { stuff: { value: "a & <b>" } },
        contract: { version: 1, schemas: {} },
        realtime: { url: "/rt" },
        loads: { user: "/api/me" },
      },
    },
  ];
}

describe.skipIf(!kernelReady)("the kernel composes the full compileToHtml document byte-for-byte", () => {
  let compiler: WebCompiler;

  beforeAll(() => {
    compiler = new WebCompiler();
  });

  it.each(
    corpus().map(
      (f) =>
        [
          f.name,
          f.source,
          f.live ?? true,
          f.studio ?? true,
          f.title ?? "App.nv",
          f.options ?? null,
        ] as const
    )
  )("composes %s identically", (name, source, live, studio, title, options) => {
    const tokens = new Tokenizer(source).tokenize();
    const parsed = new Parser(tokens as never).parse() as unknown as {
      root: ElementNode | null;
      diagnostics: unknown[];
    };
    expect(parsed.root, `${name}: the TS parser must produce a root for the corpus`).toBeTruthy();
    const tsDoc = compiler.compileToHtml(parsed.root!, {
      title,
      enableLiveReload: live,
      enableStudioBridge: studio,
      ...(options ?? {}),
    } as never);

    const stdin = `${source}\n\n\n${JSON.stringify({
      title,
      enableLiveReload: live,
      enableStudioBridge: studio,
      ...(options ?? {}),
    })}`;
    const out = JSON.parse(
      execFileSync(EXE, ["document"], { input: stdin, encoding: "utf-8" })
    ) as { ok: boolean; kind?: string; doc?: string };
    if (!out.ok) {
      throw new Error(`kernel refused the fixture (${out.kind}) - the corpus is ahead of the slice: ${name}`);
    }
    expect(out.doc, name).toBe(tsDoc);
  });
});

/** A free TCP port (grabbed through the OS's own port 0 mechanics). */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as net.AddressInfo).port;
      server.close(() => resolve(port));
    });
  });
}

interface KernelServer {
  port: number;
  stop: () => void;
}

/** Spawn the native dev server and wait for the status endpoint. */
async function startKernelServer(entryPath: string, extraArgs: string[], extraEnv?: Record<string, string>): Promise<KernelServer> {
  const port = await freePort();
  const child = spawn(EXE, ["serve", entryPath, "--port", String(port), ...extraArgs], {
    stdio: ["ignore", "ignore", "ignore"],
    env: extraEnv ? { ...process.env, ...extraEnv } : process.env,
  });
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline && child.exitCode === null) {
    try {
      // A 401 counts as up too: in gateReads mode even status is gated.
      const res = await fetch(`http://127.0.0.1:${port}/__nova_api/status`);
      if (res.ok || res.status === 401) {
        return {
          port,
          stop: () => {
            child.kill();
          },
        };
      }
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  child.kill();
  throw new Error("kernel dev server did not come up in time");
}

/** The temp tree a Studio-core server runs in (entry + project pages). */
function studioFixtureDir(): string {
  const dir = fs.mkdtempSync(path.join(process.env.TEMP ?? process.cwd(), "nova-studio-"));
  const project = path.join(dir, "project");
  fs.mkdirSync(path.join(project, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(project, "App.nv"),
    'component App { render { view { text(content: "Hello") } } }'
  );
  fs.writeFileSync(
    path.join(project, "src", "About.nv"),
    'component About { render { view { text(content: "About page") } } }'
  );
  fs.writeFileSync(
    path.join(project, "nova.project.json"),
    JSON.stringify({ name: "Nova App", entry: "App.nv", routes: {} }, null, 2)
  );
  return dir;
}

describe.skipIf(!kernelReady)("the kernel Studio core serves the TS surfaces", () => {
  let dir: string;
  let entryPath: string;
  let server: KernelServer;
  const entry = 'component App { render { view { text(content: "Hello") } } }';

  beforeAll(async () => {
    dir = studioFixtureDir();
    entryPath = path.join(dir, "project", "App.nv");
    server = await startKernelServer(entryPath, ["--project", path.join(dir, "project")]);
  });

  afterAll(() => {
    server?.stop();
  });

  it("serves the studio page byte-identical to renderStudioHtml", async () => {
    const res = await fetch(`http://127.0.0.1:${server.port}/__nova_studio`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(res.headers.get("x-frame-options")).toBe("SAMEORIGIN");
    const body = await res.text();
    expect(body).toBe(renderStudioHtml("Nova App", "App.nv"));
  });

  it("serves the alias /studio path too", async () => {
    const res = await fetch(`http://127.0.0.1:${server.port}/studio`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(renderStudioHtml("Nova App", "App.nv"));
  });

  it("answers the CORS preflight with 204", async () => {
    const res = await fetch(`http://127.0.0.1:${server.port}/__nova_api/source`, { method: "OPTIONS" });
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-methods")).toBe("GET, POST, OPTIONS");
    expect(res.headers.get("access-control-allow-headers")).toBe("Content-Type, Authorization");
  });

  it("serves the entry source with the TS text hash", async () => {
    const res = await fetch(`http://127.0.0.1:${server.port}/__nova_api/source`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      success: boolean;
      source: string;
      fileName: string;
      componentName: string;
      hash: string;
      version: number;
    };
    expect(body.success).toBe(true);
    expect(body.source).toBe(entry);
    expect(body.fileName).toBe("App.nv");
    expect(body.componentName).toBe("App");
    expect(body.hash).toBe(computeTextHash(entry));
  });

  it("resolves the ?component= query into the project pages", async () => {
    const about = await fetch(
      `http://127.0.0.1:${server.port}/__nova_api/source?component=About.nv`
    );
    expect(about.status).toBe(200);
    const aboutBody = (await about.json()) as { source: string; componentName: string };
    expect(aboutBody.source).toBe(
      'component About { render { view { text(content: "About page") } } }'
    );
    expect(aboutBody.componentName).toBe("About");
    const missing = await fetch(
      `http://127.0.0.1:${server.port}/__nova_api/source?component=Missing.nv`
    );
    expect(missing.status).toBe(404);
  });

  it("applies source POST writes through verification and the hash", async () => {
    const replacement = 'component App { render { view { text(content: "Edited") } } }';
    const res = await fetch(`http://127.0.0.1:${server.port}/__nova_api/source`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ source: replacement }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      success: boolean;
      source: string;
      hash: string;
      version: number;
    };
    expect(body.success).toBe(true);
    expect(body.source).toBe(replacement);
    expect(body.hash).toBe(computeTextHash(replacement));
    expect(fs.readFileSync(entryPath, "utf-8")).toBe(replacement);
    const get = await fetch(`http://127.0.0.1:${server.port}/__nova_api/source`);
    expect(((await get.json()) as { version: number }).version).toBe((body as { version: number }).version);

    // A syntax-broken buffer refuses the write.
    const broken = await fetch(`http://127.0.0.1:${server.port}/__nova_api/source`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ source: "\u0000not a component" }),
    });
    expect(broken.status).toBe(200);
    const brokenBody = (await broken.json()) as { success: boolean };
    expect(brokenBody.success).toBe(false);
    expect(fs.readFileSync(entryPath, "utf-8")).toBe(replacement);
  });

  it("lists the project route table", async () => {
    const res = await fetch(`http://127.0.0.1:${server.port}/__nova_api/routes`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { routes: Record<string, string>; availablePages: string[] };
    expect(body.routes).toEqual({ "/": "App.nv" });
    expect(body.availablePages).toEqual(["App.nv", "src/About.nv"]);
  });

  it("boilerplates a new route page and records it in the manifest", async () => {
    const res = await fetch(`http://127.0.0.1:${server.port}/__nova_api/routes`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ route: "/pricing" }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      success: boolean;
      route: string;
      pageFile: string;
      componentName: string;
      routes: Record<string, string>;
    };
    expect(body.success).toBe(true);
    expect(body.route).toBe("/pricing");
    expect(body.pageFile).toBe("PricingPage.nv");
    expect(body.componentName).toBe("PricingPage");
    expect(body.routes["/pricing"]).toBe("PricingPage.nv");

    const page = fs.readFileSync(path.join(dir, "project", "PricingPage.nv"), "utf-8");
    expect(page).toBe(
      'component PricingPage {\n  render {\n    view(padding: 24, background: "#0f172a", color: "#f8fafc") {\n      text(content: "Page: /pricing", color: "#38bdf8", font-size: 20)\n      text(content: "Welcome to the PricingPage route.", color: "#94a3b8")\n    }\n  }\n}\n'
    );
    // The boilerplate must parse in the TS parser too.
    expect(new Parser(new Tokenizer(page).tokenize() as never).parse()).toBeTruthy();

    const manifest = JSON.parse(
      fs.readFileSync(path.join(dir, "project", "nova.project.json"), "utf-8")
    ) as { routes: Record<string, string> };
    expect(manifest.routes["/pricing"]).toBe("PricingPage.nv");

    const bad = await fetch(`http://127.0.0.1:${server.port}/__nova_api/routes`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ route: "pricing" }),
    });
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { error: string }).error).toBe("Route must start with '/'");
  });

  it("404s the unknown API endpoints with the TS shape", async () => {
    const res = await fetch(`http://127.0.0.1:${server.port}/__nova_api/nope-missing`);
    expect(res.status).toBe(404);
    expect(((await res.json()) as { error: string }).error).toBe(
      "API endpoint '/__nova_api/nope-missing' not found."
    );
  });

  it("persists the theme settings into the manifest", async () => {
    const res = await fetch(`http://127.0.0.1:${server.port}/__nova_api/theme`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ theme: "light", themePreset: "ocean", themeTokens: { accentColor: "#ff0000" } }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      success: boolean;
      theme: string;
      themePreset?: string;
      themeTokens: Record<string, string>;
      fonts: unknown[];
    };
    expect(body.success).toBe(true);
    expect(body.theme).toBe("light");
    expect(body.themePreset).toBe("ocean");
    expect(body.themeTokens).toEqual({ accentColor: "#ff0000" });
    expect(body.fonts).toEqual([]);
    const manifest = JSON.parse(
      fs.readFileSync(path.join(dir, "project", "nova.project.json"), "utf-8")
    ) as { settings: Record<string, unknown> };
    expect(manifest.settings.theme).toBe("light");
    expect(manifest.settings.themePreset).toBe("ocean");
    expect(manifest.settings.themeTokens).toEqual({ accentColor: "#ff0000" });

    // A null or empty preset clears the key; the response then omits it.
    const cleared = await fetch(`http://127.0.0.1:${server.port}/__nova_api/theme`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ themePreset: null }),
    });
    expect(cleared.status).toBe(200);
    const clearedBody = (await cleared.json()) as Record<string, unknown>;
    expect(clearedBody).toEqual({
      success: true,
      theme: "light",
      themeTokens: { accentColor: "#ff0000" },
      fonts: [],
    });
    expect("themePreset" in clearedBody).toBe(false);
    const after = JSON.parse(
      fs.readFileSync(path.join(dir, "project", "nova.project.json"), "utf-8")
    ) as { settings: Record<string, unknown> };
    expect("themePreset" in after.settings).toBe(false);

    // A fresh manifest without theme keys answers the defaults.
    const otherDir = fs.mkdtempSync(path.join(process.env.TEMP ?? process.cwd(), "nova-theme-"));
    const otherProject = path.join(otherDir, "project");
    fs.mkdirSync(otherProject, { recursive: true });
    fs.writeFileSync(path.join(otherProject, "App.nv"), entry);
    fs.writeFileSync(path.join(otherProject, "nova.project.json"), JSON.stringify({ routes: {} }));
    const other = await startKernelServer(path.join(otherProject, "App.nv"), ["--project", otherProject]);
    try {
      const defaults = await fetch(`http://127.0.0.1:${other.port}/__nova_api/theme`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      expect(defaults.status).toBe(200);
      expect((await defaults.json()) as Record<string, unknown>).toEqual({
        success: true,
        theme: "dark",
        themeTokens: {},
        fonts: [],
      });
    } finally {
      other.stop();
    }
  });
});

describe.skipIf(!kernelReady)("the kernel .nv serializer matches printNovaComponent", () => {
  const corpus: { name: string; source: string; componentName?: string }[] = [
    { name: "minimal", source: 'component App { render { view { text(content: "Hello") } } }' },
    {
      name: "props + state",
      source:
        'component Counter(count: 0, label: "Click \\"me\\" and\\nstuff") {\n  state ten = 10\n  state title = "Hi"\n  render { view { text(content: "{label} {count} {ten}") } }\n}',
    },
    {
      name: "style + attributes",
      source:
        'component App { render { view(style_color: "red", padding: 24) { text(content: "x", color: "#111") } } }',
    },
    {
      name: "if/else",
      source:
        'component App { render { view { if (count > 0) { text(content: "pos") } else { text(content: "neg") } } } }',
    },
    {
      name: "if without else",
      source: 'component App { render { if (ready) { text(content: "go") } } }',
    },
    {
      name: "for with loop options",
      source:
        'component App { render { for (item in rows, virtual: "40", overscan: "5") { text(content: "{item}") } } }',
    },
    {
      name: "empty container braces",
      source: 'component App { render { view(padding: 1) {} } }',
    },
    {
      name: "leaf void element",
      source: 'component App { render { image(src: "/a.png", alt: "A") } }',
    },
    {
      name: "custom component tag",
      source: 'component App { render { view { FancyCard(title: "T") {} } } }',
    },
    {
      name: "escape round-trip",
      source:
        'component App { render { text(content: "a\\\\b\\"c\\nd\\te\\rf\\bg\\vh\\0i") } }',
    },
    {
      name: "componentName override",
      source: 'component App { render { view { text(content: "{name}") } } }',
      componentName: "RenamedPage",
    },
  ];

  it.each(corpus.map((c) => [c.name, c.source, c.componentName] as const))(
    "reprints %s byte-identically",
    (name, source, componentNameOverride) => {
      const tokens = new Tokenizer(source).tokenize();
      const parsed = new Parser(tokens as never).parse() as unknown as {
        root: ElementNode;
        componentName: string;
        props: { name: string; defaultValue?: unknown }[];
        state: { name: string; initialValue: unknown }[];
      };
      expect(parsed.root, `${name}: the TS parser must produce a root`).toBeTruthy();
      const ts = printNovaComponent(
        componentNameOverride ?? parsed.componentName,
        parsed.root,
        parsed.props as never,
        parsed.state as never
      );
      const stdin = `${source}\n\n\n${JSON.stringify(componentNameOverride ? { componentName: componentNameOverride } : {})}`;
      const out = JSON.parse(execFileSync(EXE, ["print"], { input: stdin, encoding: "utf-8" })) as {
        ok: boolean;
        printed?: string;
      };
      expect(out.ok, name).toBe(true);
      expect(out.printed, name).toBe(ts);

      // And the canonical print re-parses identically (round-trip stability).
      const reparsed = new Parser(new Tokenizer(out.printed!).tokenize() as never).parse() as unknown as {
        root: ElementNode | null;
      };
      expect(reparsed.root, `${name}: the reprinted source must parse`).toBeTruthy();
      const rerun = JSON.parse(
        execFileSync(EXE, ["print"], { input: `${out.printed}\n\n\n{}`, encoding: "utf-8" })
      ) as { printed: string };
      expect(rerun.printed, `${name}: the print must be canonical (idempotent)`).toBe(out.printed);
    }
  );
});

describe.skipIf(!kernelReady)("the kernel capability gate (F-31)", () => {
  let dir: string;
  let entryPath: string;
  let server: KernelServer;

  beforeAll(async () => {
    dir = studioFixtureDir();
    entryPath = path.join(dir, "project", "App.nv");
    server = await startKernelServer(entryPath, ["--project", path.join(dir, "project"), "--studio-gate"]);
  });

  afterAll(() => {
    server?.stop();
  });

  it("refuses mutating requests without a capability token", async () => {
    const res = await fetch(`http://127.0.0.1:${server.port}/__nova_api/reload`, {
      method: "POST",
      body: "",
    });
    expect(res.status).toBe(401);
    expect((await res.json()) as { success: boolean; error: string }).toEqual({
      success: false,
      error: "Capability token required",
    });
  });

  it("refuses unknown tokens", async () => {
    const res = await fetch(`http://127.0.0.1:${server.port}/__nova_api/reload`, {
      method: "POST",
      headers: { "x-nova-capability": "not-a-real-token" },
      body: "component App { render { view { text(content: \"x\") } } }",
    });
    expect(res.status).toBe(401);
    expect(((await res.json()) as { error: string }).error).toBe("Unknown or expired capability token");
  });

  it("fuses the capability token into the studio page and accepts it on mutations", async () => {
    const studio = await fetch(`http://127.0.0.1:${server.port}/__nova_studio`);
    const html = await studio.text();
    const match = html.match(/window\.__NOVA_CAPABILITY__=("[^"]+")/);
    expect(match).toBeTruthy();
    const token = JSON.parse(match![1]) as string;
    expect(token.length).toBeGreaterThan(0);
    expect(html).toContain("<head><script>window.__NOVA_CAPABILITY__=");

    // The accepted token unblocks the write; the ungated flow proves the write
    // path itself, so only the 200 slip is asserted here.
    const res = await fetch(`http://127.0.0.1:${server.port}/__nova_api/reload`, {
      method: "POST",
      headers: { "x-nova-capability": token, "Content-Type": "text/plain" },
      body: 'component App { render { view { text(content: "Gated edit") } } }',
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { success: boolean }).success).toBe(true);

    // The query-string escape hatch serves the SSE-style GETs.
    const retry = await fetch(
      `http://127.0.0.1:${server.port}/__nova_api/source?capability=${encodeURIComponent(token)}`
    );
    expect(retry.status).toBe(200);
  });
});

describe.skipIf(!kernelReady)("the kernel gate-reads mode (--gate-reads)", () => {
  let dir: string;
  let entryPath: string;
  let server: KernelServer;

  beforeAll(async () => {
    dir = studioFixtureDir();
    entryPath = path.join(dir, "project", "App.nv");
    server = await startKernelServer(entryPath, ["--project", path.join(dir, "project"), "--gate-reads"]);
  });

  afterAll(() => {
    server?.stop();
  });

  it("gates every API read behind the capability too", async () => {
    const refused = await fetch(`http://127.0.0.1:${server.port}/__nova_api/source`);
    expect(refused.status).toBe(401);
    expect(((await refused.json()) as { error: string }).error).toBe("Capability token required");

    // The studio page still serves (only API reads are gated) and carries the
    // token that unlocks the reads.
    const studio = await fetch(`http://127.0.0.1:${server.port}/__nova_studio`);
    expect(studio.status).toBe(200);
    const html = await studio.text();
    const match = html.match(/window\.__NOVA_CAPABILITY__=("[^"]+")/);
    expect(match).toBeTruthy();
    const token = JSON.parse(match![1]) as string;
    const allowed = await fetch(
      `http://127.0.0.1:${server.port}/__nova_api/source?capability=${encodeURIComponent(token)}`
    );
    expect(allowed.status).toBe(200);
  });
});

describe.skipIf(!kernelReady)("the kernel document operations drive the TS undo journal", () => {
  let dir: string;
  let entryPath: string;
  let server: KernelServer;
  const entry = 'component App { render { view { text(content: "Hello") } } }';
  let textId = "";
  let rootId = "";
  /** The canonical print of the untouched fixture (the post-operation file form). */
  let basePrint = "";

  /** The parsed TS tree of a source string (ids match the kernel parser). */
  function parseTree(source: string): ElementNode {
    const parsed = new Parser(new Tokenizer(source).tokenize(), "App.nv").parse();
    return parsed.root as ElementNode;
  }

  beforeAll(async () => {
    dir = studioFixtureDir();
    entryPath = path.join(dir, "project", "App.nv");
    server = await startKernelServer(entryPath, ["--project", path.join(dir, "project")]);
    const tree = parseTree(entry);
    rootId = tree.id;
    textId = (tree.children as ElementNode[])[0].id;
    basePrint = printNovaComponent("App", tree);
  });

  afterAll(() => {
    server?.stop();
  });

  function api(name: string, body?: unknown): Promise<Response> {
    return fetch(`http://127.0.0.1:${server.port}/__nova_api/${name}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  it("applies a set-property operation and persists the canonical reprint", async () => {
    const res = await api("operation", {
      type: "set-property",
      targetId: textId,
      key: "content",
      value: "Edited",
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      success: boolean;
      document: ElementNode;
      canUndo: boolean;
      canRedo: boolean;
    };
    expect(body.success).toBe(true);
    expect(body.canUndo).toBe(true);
    expect(body.canRedo).toBe(false);
    expect(body.document.id).toBe(rootId);
    const child = (body.document.children as ElementNode[])[0];
    expect(child.id).toBe(textId);
    expect(child.parentId).toBe(rootId);
    expect((child.attributes as Record<string, unknown>).content).toBe("Edited");

    // The entry file carries the canonical re-print (byte-parity with TS).
    const mutated = parseTree(entry);
    ((mutated.children as ElementNode[])[0].attributes as Record<string, unknown>).content =
      "Edited";
    expect(fs.readFileSync(entryPath, "utf-8")).toBe(printNovaComponent("App", mutated));
  });

  it("undoes and redoes the operation through the journal", async () => {
    const undo = await api("undo");
    expect(undo.status).toBe(200);
    const undoBody = (await undo.json()) as {
      success: boolean;
      undone: boolean;
      canUndo: boolean;
      canRedo: boolean;
    };
    expect(undoBody).toMatchObject({ success: true, undone: true, canUndo: false, canRedo: true });
    expect(fs.readFileSync(entryPath, "utf-8")).toBe(basePrint);

    const redo = await api("redo");
    expect(redo.status).toBe(200);
    const redoBody = (await redo.json()) as {
      success: boolean;
      redone: boolean;
      canUndo: boolean;
    };
    expect(redoBody).toMatchObject({ success: true, redone: true, canUndo: true });
    expect(fs.readFileSync(entryPath, "utf-8")).toContain('content: "Edited"');

    // An exhausted redo stack reports the no-op without failing.
    const spent = await api("redo");
    expect(((await spent.json()) as { redone: boolean }).redone).toBe(false);

    // Park the journal back on the base state: the redo leaves the op on the
    // undo stack, so one more undo restores `Hello` for the next test.
    const cleanup = await api("undo");
    expect(((await cleanup.json()) as { undone: boolean }).undone).toBe(true);
    expect(fs.readFileSync(entryPath, "utf-8")).toBe(basePrint);
  });

  it("inserts and removes nodes through the same journal", async () => {
    const insert = await api("operation", {
      type: "insert-node",
      parentId: rootId,
      node: {
        tag: "text",
        id: "text-inserted",
        attributes: { content: "Inserted" },
        styles: {},
        children: [],
      },
    });
    expect(insert.status).toBe(200);
    expect(fs.readFileSync(entryPath, "utf-8")).toContain('content: "Inserted"');

    const remove = await api("operation", { type: "remove-node", targetId: "text-inserted" });
    expect(remove.status).toBe(200);
    expect(fs.readFileSync(entryPath, "utf-8")).toBe(basePrint);

    // Undo lands back on the inserted state, then the second undo on the base.
    await api("undo");
    expect(fs.readFileSync(entryPath, "utf-8")).toContain('content: "Inserted"');
    await api("undo");
    expect(fs.readFileSync(entryPath, "utf-8")).toBe(basePrint);

    // Redo replays both.
    await api("redo");
    expect(fs.readFileSync(entryPath, "utf-8")).toContain('content: "Inserted"');
    const second = await api("redo");
    expect(fs.readFileSync(entryPath, "utf-8")).toBe(basePrint);
    expect(((await second.json()) as { canUndo: boolean }).canUndo).toBe(true);
  });

  it("refuses missing targets with the SYNC-4004 diagnostic", async () => {
    const res = await api("operation", {
      type: "set-property",
      targetId: "nope-0",
      key: "content",
      value: "x",
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as {
      success: boolean;
      error: string;
      diagnostics: { code: string; severity: string; primary: { uri: string } }[];
    };
    expect(body.success).toBe(false);
    expect(body.error).toBe("Target node with ID 'nope-0' not found.");
    expect(body.diagnostics).toHaveLength(1);
    expect(body.diagnostics[0].code).toBe("NOVA-SYNC-4004");
    expect(body.diagnostics[0].severity).toBe("warning");
    expect(body.diagnostics[0].primary.uri).toBe("nope-0");
    // The failed write-back leaves the entry untouched.
    expect(fs.readFileSync(entryPath, "utf-8")).toBe(basePrint);
  });

  it("refuses malformed and unknown operation bodies", async () => {
    const malformed = await fetch(`http://127.0.0.1:${server.port}/__nova_api/operation`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{not json",
    });
    expect(malformed.status).toBe(400);
    expect(((await malformed.json()) as { error: string }).error).toBe("Malformed JSON body");

    const unknown = await api("operation", { type: "teleport", targetId: textId });
    expect(unknown.status).toBe(400);
    const body = (await unknown.json()) as { success: boolean; error: string };
    expect(body.success).toBe(false);
    expect(body.error).toContain("Unknown operation type 'teleport'");
  });
});

describe.skipIf(!kernelReady)("the kernel Studio medium endpoints mirror the TS Studio", () => {
  let dir: string;
  let entryPath: string;
  let manifestPath: string;
  let baseManifest: string;
  let server: KernelServer;
  let rootId = "";
  let textId = "";
  const entry = 'component App { state count = 1 render { view { text(content: "Hello") } } }';

  /** The parsed TS tree of a source string (ids match the kernel parser). */
  function parseTree(source: string): ElementNode {
    const parsed = new Parser(new Tokenizer(source).tokenize(), "App.nv").parse();
    return parsed.root as ElementNode;
  }

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(process.env.TEMP ?? process.cwd(), "nova-medium-"));
    const project = path.join(dir, "project");
    fs.mkdirSync(project, { recursive: true });
    fs.writeFileSync(path.join(project, "App.nv"), entry);
    fs.writeFileSync(
      path.join(project, "About.nv"),
      'component About { render { view { text(content: "About page") } } }'
    );
    manifestPath = path.join(project, "nova.project.json");
    baseManifest = JSON.stringify(
      {
        name: "Nova App",
        entry: "App.nv",
        routes: {},
        settings: {
          theme: "midnight",
          themeTokens: { "bg-base": "#101014" },
          fonts: [{ family: "Roboto", category: "sans-serif", weights: [400, 700] }],
        },
      },
      null,
      2
    );
    fs.writeFileSync(manifestPath, baseManifest);
    entryPath = path.join(project, "App.nv");
    server = await startKernelServer(entryPath, ["--project", project]);
    const tree = parseTree(entry);
    rootId = tree.id;
    textId = (tree.children as ElementNode[])[0].id;
  });

  afterAll(() => {
    server?.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function api(name: string, body?: unknown): Promise<Response> {
    return fetch(`http://127.0.0.1:${server.port}/__nova_api/${name}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  it("serves the project snapshot for the Studio boot", async () => {
    const res = await fetch(`http://127.0.0.1:${server.port}/__nova_api/project`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      success: boolean;
      appName: string;
      entryFile: string;
      entryComponentName: string;
      customComponents: string[];
      props: { name: string }[];
      state: { name: string; initialValue: number }[];
      document: ElementNode;
      canUndo: boolean;
      canRedo: boolean;
      theme: string;
      themeTokens: Record<string, string>;
      fonts: { family: string }[];
      diagnostics: unknown[];
    };
    expect(body.success).toBe(true);
    expect(body.appName).toBe("Nova App");
    expect(body.entryFile).toBe("App.nv");
    expect(body.entryComponentName).toBe("App");
    expect(body.customComponents).toEqual(["About"]);
    expect(body.props).toEqual([]);
    expect(body.state).toEqual([{ name: "count", initialValue: 1 }]);
    expect(body.document.id).toBe(rootId);
    expect((body.document.children as ElementNode[])[0].id).toBe(textId);
    expect(body.canUndo).toBe(false);
    expect(body.canRedo).toBe(false);
    expect(body.theme).toBe("midnight");
    expect(body.themeTokens).toEqual({ "bg-base": "#101014" });
    expect(body.fonts).toEqual([{ family: "Roboto", category: "sans-serif", weights: [400, 700] }]);
    expect(body.diagnostics).toEqual([]);
  });

  it("serves the entry state and props survey", async () => {
    const res = await fetch(`http://127.0.0.1:${server.port}/__nova_api/state`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      success: boolean;
      componentName: string;
      state: { name: string; initialValue: number }[];
      props: unknown[];
    };
    expect(body.success).toBe(true);
    expect(body.componentName).toBe("App");
    expect(body.state).toEqual([{ name: "count", initialValue: 1 }]);
    expect(body.props).toEqual([]);
  });

  it("mutates a state variable and persists the canonical reprint", async () => {
    const res = await api("state", { key: "count", value: 7 });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      success: boolean;
      key: string;
      value: number;
      action: string;
      state: { name: string; initialValue: number }[];
    };
    expect(body.success).toBe(true);
    expect(body.key).toBe("count");
    expect(body.value).toBe(7);
    expect(body.action).toBe("api_mutation");
    expect(body.state).toEqual([{ name: "count", initialValue: 7 }]);
    expect(fs.readFileSync(entryPath, "utf-8")).toContain("state count = 7");

    // Revert through the same endpoint (restores the fixture for later tests).
    const revert = await api("state", { key: "count", value: 1 });
    expect(((await revert.json()) as { state: { initialValue: number }[] }).state[0].initialValue).toBe(1);
    expect(fs.readFileSync(entryPath, "utf-8")).toBe(
      printNovaComponent("App", parseTree(entry), [], [{ name: "count", initialValue: 1 }])
    );
  });

  it("refuses unknown state keys and missing key fields", async () => {
    const missing = await api("state", { value: 1 });
    expect(missing.status).toBe(400);
    expect(((await missing.json()) as { error: string }).error).toBe(
      "Missing or invalid 'key' parameter."
    );

    const unknown = await api("state", { key: "nope", value: 1 });
    expect(unknown.status).toBe(404);
    expect(((await unknown.json()) as { error: string }).error).toBe(
      "No state entry 'nope' on component 'App'."
    );
  });

  it("serves the default motion document when the manifest has none", async () => {
    const res = await fetch(`http://127.0.0.1:${server.port}/__nova_api/motion`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { success: boolean; motion: { animations: unknown[] } };
    expect(body.success).toBe(true);
    expect(body.motion).toEqual({ animations: [] });
  });

  it("validates and persists a motion document into the manifest", async () => {
    const raw = {
      animations: [
        {
          name: "fade-in",
          trigger: "load",
          delay: 0,
          duration: "300ms",
          easing: "ease",
          keyframes: [
            { offset: 0, properties: { opacity: 0 } },
            { offset: 1, properties: { opacity: 1 } },
          ],
        },
      ],
    };
    const res = await api("motion", { motion: raw });
    expect(res.status).toBe(200);
    fetch;
    const body = (await res.json()) as {
      success: boolean;
      motion: { animations: unknown[] };
      diagnostics: unknown[];
    };
    expect(body.success).toBe(true);
    expect(body.motion.animations[0]).toMatchObject({ name: "fade-in", trigger: "load" });

    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf-8")) as {
      motion: unknown;
      name: string;
    };
    expect(manifest.motion).toEqual(body.motion);
    expect(manifest.name).toBe("Nova App");

    const again = await fetch(`http://127.0.0.1:${server.port}/__nova_api/motion`);
    expect(((await again.json()) as { motion: { animations: unknown[] } }).motion).toEqual(
      body.motion
    );
  });

  it("refuses invalid motion documents with the TS diagnostics", async () => {
    fetch;
    const res = await api("motion", { motion: { animations: [{ name: "bad-animation" }] } });
    expect(res.status).toBe(400);
    const body = (await res.json()) as {
      success: boolean;
      error: string;
      diagnostics: { code: string; severity: string }[];
    };
    expect(body.success).toBe(false);
    expect(body.error).toBe("Invalid motion document.");
    expect(body.diagnostics.length).toBeGreaterThan(0);
    expect(body.diagnostics[0].severity).toBe("error");
    expect(body.diagnostics[0].code).toMatch(/^NOVA-MOT-/);
  });

  it("serves the font catalog with manifest-installed flags", async () => {
    const res = await fetch(`http://127.0.0.1:${server.port}/__nova_api/fonts`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      success: boolean;
      families: { family: string; installed: boolean }[];
    };
    expect(body.success).toBe(true);
    expect(body.families.length).toBe(novaFontCatalog().length);
    const roboto = body.families.find((f) => f.family === "Roboto");
    const notInstalled = body.families.filter((f) => f.installed);
    expect(roboto?.installed).toBe(true);
    expect(notInstalled.map((f) => f.family)).toEqual(["Roboto"]);
  });
});

describe.skipIf(!kernelReady)("the kernel Studio snippets and assets mirror the TS backend", () => {
  let dir: string;
  let entryPath: string;
  let server: KernelServer;
  const entry =
    'component App { render { view { image(src: "assets/photo.jpg", alt: "Photo") } } }';

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(process.env.TEMP ?? process.cwd(), "nova-assets-"));
    const project = path.join(dir, "project");
    fs.mkdirSync(path.join(project, "assets"), { recursive: true });
    fs.writeFileSync(path.join(project, "App.nv"), entry);
    // One referenced file and two content-identical unused duplicates.
    const photo = crypto.createHash("sha256").update("photo-bytes").digest("hex");
    fs.writeFileSync(path.join(project, "assets", "photo.jpg"), "photo-bytes");
    fs.writeFileSync(path.join(project, "assets", "hash-check.txt"), photo);
    fs.writeFileSync(path.join(project, "assets", "dup-a.png"), "same-content");
    fs.writeFileSync(path.join(project, "assets", "dup-b.png"), "same-content");
    fs.writeFileSync(
      path.join(project, "nova.project.json"),
      JSON.stringify({ name: "Assets", entry: "App.nv", routes: {} }, null, 2)
    );
    entryPath = path.join(project, "App.nv");
    server = await startKernelServer(entryPath, ["--project", project]);
  });

  afterAll(() => {
    server?.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function api(name: string, body?: unknown): Promise<Response> {
    return fetch(`http://127.0.0.1:${server.port}/__nova_api/${name}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  it("mirrors the component library index byte-for-byte", async () => {
    const res = await fetch(`http://127.0.0.1:${server.port}/__nova_api/snippets`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      success: boolean;
      snippets: { name: string; category: string; bytes: number }[];
    };
    expect(body.success).toBe(true);
    const tsSnippets = Object.entries(STUDIO_COMPONENT_LIBRARY).map(([name, source]) => ({
      name,
      category: /nav|footer/i.test(name)
        ? "Layout"
        : /form/i.test(name)
          ? "Forms"
          : /pricing|cta|hero/i.test(name)
            ? "Marketing"
            : "Content",
      bytes: source.length,
    }));
    expect(body.snippets).toEqual(tsSnippets);
  });

  it("hands back a fresh-id snippet node and 404s unknown names", async () => {
    const first = await api("snippet", { name: "Hero section" });
    expect(first.status).toBe(200);
    const firstBody = (await first.json()) as {
      success: boolean;
      name: string;
      node: { id: string; tag: string; children: { id: string }[] };
    };
    expect(firstBody.success).toBe(true);
    expect(firstBody.name).toBe("Hero section");
    expect(firstBody.node.tag).toBe("view");
    expect(firstBody.node.id).toMatch(/^lib-[0-9a-z]+-0-view$/);

    const second = await api("snippet", { name: "Hero section" });
    const secondBody = (await second.json()) as { node: { id: string; children: { id: string }[] } };
    expect(secondBody.node.id).not.toBe(firstBody.node.id);
    expect(secondBody.node.children[0].id).not.toBe(firstBody.node.children[0].id);

    const unknown = await api("snippet", { name: "Not in the library" });
    expect(unknown.status).toBe(404);
    expect(((await unknown.json()) as { error: string }).error).toBe("Unknown library snippet");
  });

  it("serves the asset index with usage and duplicates", async () => {
    const res = await fetch(`http://127.0.0.1:${server.port}/__nova_api/assets`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      success: boolean;
      assetsDir: string;
      count: number;
      unused: string[];
      duplicates: string[][];
      stale: boolean;
      refreshing: boolean;
      assets: { path: string; kind: string; size: number; hash: string; used: boolean; referencedBy: string[] }[];
    };
    expect(body.success).toBe(true);
    expect(body.assetsDir).toBe("assets");
    expect(body.count).toBe(4);
    expect(body.unused).toEqual(["assets/dup-a.png", "assets/dup-b.png", "assets/hash-check.txt"]);
    expect(body.stale).toBe(false);
    expect(body.refreshing).toBe(false);

    const photo = body.assets.find((a) => a.path === "assets/photo.jpg");
    expect(photo?.used).toBe(true);
    expect(photo?.referencedBy).toEqual(["App.nv"]);
    expect(photo?.kind).toBe("image");
    expect(photo?.hash).toBe(crypto.createHash("sha256").update("photo-bytes").digest("hex"));
    expect(body.assets.find((a) => a.path === "assets/hash-check.txt")?.kind).toBe("other");

    const duplicatePaths = body.duplicates.flat().sort();
    expect(duplicatePaths).toEqual(["assets/dup-a.png", "assets/dup-b.png"]);
  });

  it("imports assets with dedupe, subdir and the refusals", async () => {
    const base64 = Buffer.from("hello-asset").toString("base64");
    const res = await api("assets/import", { name: "hello.bin", dataBase64: base64 });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      success: boolean;
      created: boolean;
      asset: { path: string; hash: string; size: number };
    };
    expect(body.success).toBe(true);
    expect(body.created).toBe(true);
    expect(body.asset.path).toBe("assets/hello.bin");
    expect(body.asset.size).toBe(11);
    expect(body.asset.hash).toBe(crypto.createHash("sha256").update("hello-asset").digest("hex"));

    // Identical content under the same name reuses the file.
    const again = await api("assets/import", { name: "hello.bin", dataBase64: base64 });
    const againBody = (await again.json()) as { created: boolean };
    expect(againBody.created).toBe(false);

    // Identical content under a new name, and a subdir slot, both store.
    const renamed = await api("assets/import", { name: "copy.bin", dataBase64: base64 });
    expect(((await renamed.json()) as { created: boolean }).created).toBe(true);
    const subdir = await api("assets/import", {
      name: "hello.bin",
      dataBase64: base64,
      subdir: "media",
    });
    expect(((await subdir.json()) as { asset: { path: string } }).asset.path).toBe(
      "assets/media/hello.bin"
    );

    const missing = await api("assets/import", { name: "x.bin" });
    expect(missing.status).toBe(400);
    expect(((await missing.json()) as { error: string }).error).toBe(
      "name and dataBase64 are required"
    );

    const empty = await api("assets/import", { name: "x.bin", dataBase64: "!!" });
    expect(empty.status).toBe(400);
    expect(((await empty.json()) as { error: string }).error).toBe("decoded payload is empty");

    expect(fs.readFileSync(path.join(dir, "project", "assets", "hello.bin"), "utf-8")).toBe(
      "hello-asset"
    );
  });

  it("removes assets with reference and existence guards", async () => {
    const referenced = await api("assets/remove", { path: "assets/photo.jpg" });
    expect(referenced.status).toBe(409);
    const refBody = (await referenced.json()) as { success: boolean; referencedBy: string[] };
    expect(refBody.success).toBe(false);
    expect(refBody.referencedBy).toEqual(["App.nv"]);

    const forced = await api("assets/remove", { path: "assets/photo.jpg", force: true });
    expect(forced.status).toBe(200);
    expect(((await forced.json()) as { removed: boolean }).removed).toBe(true);
    expect(fs.existsSync(path.join(dir, "project", "assets", "photo.jpg"))).toBe(false);

    const missing = await api("assets/remove", { path: "assets/photo.jpg" });
    expect(missing.status).toBe(404);
    expect(((await missing.json()) as { error: string }).error).toBe("Asset not found");

    const outside = await api("assets/remove", { path: "App.nv" });
    expect(outside.status).toBe(404);

    const plain = await api("assets/remove", { path: "assets/hello.bin" });
    expect(plain.status).toBe(200);
    expect(((await plain.json()) as { removed: boolean }).removed).toBe(true);

    expect(fs.existsSync(path.join(dir, "project", "assets", "media", "hello.bin"))).toBe(true);
  });
});

describe.skipIf(!kernelReady)("the kernel export endpoint mirrors the TS export pipeline", () => {
  let dir: string;
  let server: KernelServer;
  const photoHash = crypto.createHash("sha256").update("photo-bytes").digest("hex");

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(process.env.TEMP ?? process.cwd(), "nova-export-"));
    const project = path.join(dir, "project");
    fs.mkdirSync(project, { recursive: true });
    fs.writeFileSync(
      path.join(project, "App.nv"),
      'component App { render { view { image(src: "photo.jpg", alt: "Photo") } } }'
    );
    fs.writeFileSync(
      path.join(project, "About.nv"),
      'component About { render { view { text(content: "About page") } } }'
    );
    fs.writeFileSync(path.join(project, "photo.jpg"), "photo-bytes");
    fs.writeFileSync(
      path.join(project, "nova.project.json"),
      JSON.stringify({ name: "Export App", entry: "App.nv", routes: { "/about": "About.nv" } }, null, 2)
    );
    server = await startKernelServer(path.join(project, "App.nv"), ["--project", project]);
  });

  afterAll(() => {
    server?.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function api(name: string, body?: unknown): Promise<Response> {
    return fetch(`http://127.0.0.1:${server.port}/__nova_api/${name}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  it("exports the minified index.html with hashed assets and the build manifest", async () => {
    const res = await api("export", {});
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      success: boolean;
      outDir: string;
      diagnostics: unknown[];
      memory: { rssMB: string; underBudget: boolean };
    };
    expect(body.success).toBe(true);
    expect(body.outDir).toBe("dist");
    expect(body.diagnostics).toEqual([]);
    expect(body.memory.underBudget).toBe(true);
    expect(Number(body.memory.rssMB)).toBeGreaterThanOrEqual(0);

    const project = path.join(dir, "project");
    const dist = path.join(project, "dist");
    const html = fs.readFileSync(path.join(dist, "index.html"), "utf-8");
    expect(html).toContain("__nova_routes");
    expect(html).toContain(`data-nova-route="/about"`);
    // The asset copy pass: the src becomes the hashed copy (base.8.ext).
    expect(html).toContain(` src="assets/photo.${photoHash.slice(0, 8)}.jpg"`);
    expect(fs.existsSync(path.join(dist, "assets", `photo.${photoHash.slice(0, 8)}.jpg`))).toBe(true);

    // The build manifest records the emitted files.
    const manifest = JSON.parse(
      fs.readFileSync(path.join(dist, "nova.manifest.json"), "utf-8")
    ) as {
      version: number;
      entry: string;
      files: { path: string; kind: string; bytes: number; hash: string }[];
    };
    expect(manifest.version).toBe(1);
    expect(manifest.entry).toBe("index.html");
    const paths = manifest.files.map((f) => f.path).sort();
    expect(paths).toContain("index.html");
    expect(paths).toContain(`assets/photo.${photoHash.slice(0, 8)}.jpg`);
    expect(manifest.files.find((f) => f.path === "index.html")?.kind).toBe("entry");
    expect(manifest.files.find((f) => f.path.startsWith("assets/photo."))?.kind).toBe("asset");
  });

  it("re-prunes stale hashed files between exports and honors minify:false", async () => {
    const project = path.join(dir, "project");
    const dist = path.join(project, "dist");
    // A stale artifact the previous build "generated" but this one does not.
    const staleName = `photo.junk${photoHash.slice(0, 8)}.jpg`;
    fs.writeFileSync(path.join(dist, "assets", staleName), "stale");
    fs.writeFileSync(
      path.join(dist, "nova.manifest.json"),
      JSON.stringify({
        version: 1,
        entry: "index.html",
        files: [
          { path: "index.html", hash: "x", bytes: 1, kind: "entry" },
          { path: `assets/${staleName}`, hash: "x", bytes: 5, kind: "asset" },
        ],
      })
    );

    const res = await api("export", { minify: false });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { success: boolean }).success).toBe(true);
    expect(fs.existsSync(path.join(dist, "assets", staleName))).toBe(false);
    // Unminified: the raw component markup and attribute spacing survive.
    const html = fs.readFileSync(path.join(dist, "index.html"), "utf-8");
    expect(html).toContain(` src="assets/photo.${photoHash.slice(0, 8)}.jpg"`);
    expect(html.length).toBeGreaterThan(500);
  });

  it("answers 200 success:false when the project manifest is missing", async () => {
    const orphan = fs.mkdtempSync(path.join(process.env.TEMP ?? process.cwd(), "nova-orphan-"));
    fs.mkdirSync(path.join(orphan, "project"), { recursive: true });
    fs.writeFileSync(
      path.join(orphan, "project", "App.nv"),
      'component App { render { view { text(content: "Hi") } } }'
    );
    const orphanServer = await startKernelServer(path.join(orphan, "project", "App.nv"), [
      "--project",
      path.join(orphan, "project"),
    ]);
    try {
      const res = await fetch(`http://127.0.0.1:${orphanServer.port}/__nova_api/export`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        success: boolean;
        diagnostics: { id: string }[];
      };
      expect(body.success).toBe(false);
      expect(body.diagnostics[0]?.id).toBe("diag-no-manifest");
    } finally {
      orphanServer.stop();
      fs.rmSync(orphan, { recursive: true, force: true });
    }
  });

  it("refuses an outDir that escapes the project", async () => {
    const res = await api("export", { outDir: "../outside" });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { success: boolean }).success).toBe(false);
  });
});


describe.skipIf(!kernelReady)("the kernel fonts/add endpoint self-hosts downloaded fonts", () => {
  let dir: string;
  let server: KernelServer;
  let token: string;
  let mock: { server: import("node:http").Server; port: number };
  const woff2Bytes = "woff2-bytes";

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(process.env.TEMP ?? process.cwd(), "nova-fonts-"));
    const project = path.join(dir, "project");
    fs.mkdirSync(project, { recursive: true });
    fs.writeFileSync(
      path.join(project, "App.nv"),
      'component App { render { view { text(content: "Hi") } } }'
    );
    fs.writeFileSync(
      path.join(project, "nova.project.json"),
      JSON.stringify({ name: "Fonts", entry: "App.nv", routes: {} }, null, 2)
    );
    mock = await new Promise((resolve) => {
      const srv = http.createServer((req, res) => {
        const url = req.url ?? "";
        if (url.startsWith("/css2")) {
          const css = [
            "@font-face {",
            "  font-family: 'Mock Serif';",
            "  font-style: italic;",
            "  font-weight: 400;",
            `  src: url(http://127.0.0.1:${(srv.address() as { port: number }).port}/files/italic.woff2) format('woff2');`,
            "}",
            "@font-face {",
            "  font-family: 'Mock Serif';",
            "  font-style: normal;",
            "  font-weight: 400;",
            `  src: url(http://127.0.0.1:${(srv.address() as { port: number }).port}/files/mock.woff2) format('woff2');`,
            "}",
          ].join("\n");
          res.writeHead(200, { "Content-Type": "text/css" });
          res.end(css);
          return;
        }
        if (url.startsWith("/files/mock.woff2")) {
          res.writeHead(200, { "Content-Type": "font/woff2" });
          res.end(woff2Bytes);
          return;
        }
        res.writeHead(200, { "Content-Type": "font/woff2" });
        res.end(woff2Bytes);
      });
      srv.listen(0, "127.0.0.1", () => {
        resolve({ server: srv, port: (srv.address() as { port: number }).port });
      });
    });
    server = await startKernelServer(
      path.join(project, "App.nv"),
      ["--project", project, "--studio-gate"],
      { NOVA_FONT_FETCH_BASE: `http://127.0.0.1:${mock.port}` }
    );
    const studio = await fetch(`http://127.0.0.1:${server.port}/__nova_studio`);
    token = JSON.parse((await studio.text()).match(/window\.__NOVA_CAPABILITY__=("[^"]+")/)![1]) as string;
  });

  afterAll(() => {
    server?.stop();
    mock?.server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function api(name: string, body?: unknown): Promise<Response> {
    return fetch(`http://127.0.0.1:${server.port}/__nova_api/${name}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-nova-capability": token },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  it("is behind the capability gate", async () => {
    const res = await fetch(`http://127.0.0.1:${server.port}/__nova_api/fonts/add`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ family: "Mock Serif" }),
    });
    expect(res.status).toBe(401);
    expect(((await res.json()) as { error: string }).error).toBe("Capability token required");
  });

  it("400s an empty family before any network", async () => {
    const res = await api("fonts/add", { family: "   " });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe("family is required");
  });

  it("downloads, self-hosts and records the font", async () => {
    const project = path.join(dir, "project");
    const res = await api("fonts/add", { family: "Mock Serif" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      success: boolean;
      family: string;
      source: string;
      bytes: number;
      fonts: { family: string; source: string; weights: number[]; style: string; display: string }[];
    };
    expect(body.success).toBe(true);
    expect(body.family).toBe("Mock Serif");
    expect(body.source).toBe("assets/fonts/mock-serif-400.woff2");
    expect(body.bytes).toBe(woff2Bytes.length);
    expect(body.fonts).toEqual([
      { family: "Mock Serif", source: "assets/fonts/mock-serif-400.woff2", weights: [400], style: "normal", display: "swap" },
    ]);
    expect(fs.readFileSync(path.join(project, "assets", "fonts", "mock-serif-400.woff2"), "utf-8")).toBe(
      woff2Bytes
    );
  });

  it("updates an existing entry and re-downloads the file", async () => {
    const project = path.join(dir, "project");
    const manifestPath = path.join(project, "nova.project.json");
    const beforeManifest = JSON.parse(fs.readFileSync(manifestPath, "utf-8"));
    beforeManifest.settings.fonts[0].note = "kept";
    fs.writeFileSync(manifestPath, JSON.stringify(beforeManifest, null, 2));

    const res = await api("fonts/add", { family: "Mock Serif", weight: 700 });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { fonts: { family: string; note: string }[] };
    expect(body.fonts).toHaveLength(1);
    expect(body.fonts[0].note).toBe("kept");
    expect(body.fonts[0].family).toBe("Mock Serif");
    expect(fs.existsSync(path.join(project, "assets", "fonts", "mock-serif-700.woff2"))).toBe(true);
  });

  it("answers the TS error when the project has no manifest", async () => {
    const orphan = fs.mkdtempSync(path.join(process.env.TEMP ?? process.cwd(), "nova-fonts-orphan-"));
    const project = path.join(orphan, "project");
    fs.mkdirSync(project, { recursive: true });
    fs.writeFileSync(path.join(project, "App.nv"), 'component App { render { view { text(content: "Hi") } } }');
    const orphanServer = await startKernelServer(path.join(project, "App.nv"), ["--project", project], {
      NOVA_FONT_FETCH_BASE: `http://127.0.0.1:${mock.port}`,
    });
    try {
      const res = await fetch(`http://127.0.0.1:${orphanServer.port}/__nova_api/fonts/add`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ family: "Mock Serif" }),
      });
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe("No nova.project.json found.");
    } finally {
      orphanServer.stop();
      fs.rmSync(orphan, { recursive: true, force: true });
    }
  });
});

describe.skipIf(!kernelReady)("the kernel serves the metrics and plugin surfaces", () => {
  let dir: string;
  let server: KernelServer;

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(process.env.TEMP ?? process.cwd(), "nova-surfaces-"));
    const project = path.join(dir, "project");
    fs.mkdirSync(project, { recursive: true });
    fs.writeFileSync(path.join(project, "App.nv"), 'component App { render { view { text(content: "Hi") } } }');
    fs.writeFileSync(
      path.join(project, "nova.project.json"),
      JSON.stringify({ name: "Surfaces", entry: "App.nv", routes: {} }, null, 2)
    );
    fs.mkdirSync(path.join(project, "assets"), { recursive: true });
    fs.writeFileSync(path.join(project, "assets", "pic.png"), "abc");
    const pluginDir = path.join(project, "node_modules", "test-helper-plugin");
    fs.mkdirSync(pluginDir, { recursive: true });
    fs.writeFileSync(
      path.join(pluginDir, "nova.plugin.json"),
      JSON.stringify({ entry: "worker.js", apiVersion: 1, capabilities: { fs: ["App.nv"] } })
    );
    server = await startKernelServer(path.join(project, "App.nv"), ["--project", project]);
  });

  afterAll(() => {
    server?.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("serves the named metrics snapshot", async () => {
    const res = await fetch(`http://127.0.0.1:${server.port}/__nova_api/metrics`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { entries: { name: string; value: unknown; unit?: string }[]; timestamp: number };
    const names = body.entries.map((e) => e.name);
    expect(names).toContain("server.version");
    expect(names).toContain("server.uptime");
    expect(names).toContain("server.requests");
    expect(names).toContain("assets.count");
    expect(names).toContain("assets.unused");
    expect(names).toContain("fonts.count");
    const assets = body.entries.find((e) => e.name === "assets.count")!;
    expect(assets.value).toBe(1);
    expect(assets.unit).toBe("count");
  });

  it("lists the discovered plugin packages with what they declare", async () => {
    const res = await fetch(`http://127.0.0.1:${server.port}/__nova_api/plugins`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      success: boolean;
      plugins: { name: string; declared: { fs: string[]; network: string[] }; apiVersion: number }[];
    };
    expect(body.success).toBe(true);
    const plugin = body.plugins.find((p) => p.name === "test-helper-plugin")!;
    expect(plugin).toBeDefined();
    expect(plugin.declared.fs).toEqual(["App.nv"]);
    expect(plugin.apiVersion).toBe(1);
  });

  it("refuses a plugin worker call explicitly (501)", async () => {
    const res = await fetch(`http://127.0.0.1:${server.port}/__nova_api/plugin/call`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ package: "test-helper-plugin", operation: "ping", args: {} }),
    });
    expect(res.status).toBe(501);
    expect((await res.json()).success).toBe(false);
  });
});

describe.skipIf(!kernelReady)("the kernel hot-reload SSE feeds asset events", () => {
  let dir: string;
  let server: KernelServer;

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(process.env.TEMP ?? process.cwd(), "nova-hotreload-"));
    const project = path.join(dir, "project");
    fs.mkdirSync(project, { recursive: true });
    fs.writeFileSync(path.join(project, "App.nv"), 'component App { render { view { text(content: "Hi") } } }');
    fs.writeFileSync(
      path.join(project, "nova.project.json"),
      JSON.stringify({ name: "HotReload", entry: "App.nv", routes: {} }, null, 2)
    );
    fs.mkdirSync(path.join(project, "assets"), { recursive: true });
    server = await startKernelServer(path.join(project, "App.nv"), ["--project", project]);
  });

  afterAll(() => {
    server?.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("streams the import and remove of an asset", async () => {
    const EventSourceMod: any = await import("eventsource");
    const EventSource = EventSourceMod.EventSource ?? EventSourceMod.default;
    const es = new EventSource(`http://127.0.0.1:${server.port}/__nova_api/plugin/hot-reload`);
    try {
      const messages: any[] = [];
      es.onmessage = (ev: any) => {
        // The polyfill also surfaces comment lines as messages.
        if (!ev.data || !String(ev.data).startsWith("{")) return;
        try {
          messages.push(JSON.parse(ev.data));
        } catch {
          // A partial frame; the next one completes it.
        }
      };

      await fetch(`http://127.0.0.1:${server.port}/__nova_api/assets/import`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "pixel.png", dataBase64: Buffer.from("bytes").toString("base64") }),
      });
      let deadline = Date.now() + 5000;
      while (Date.now() < deadline && !messages.some((m) => m.action === "import")) {
        await new Promise((r) => setTimeout(r, 50));
      }
      const imported = messages.find((m) => m.action === "import")!;
      expect(imported).toBeDefined();
      expect(imported.type).toBe("plugin-hot-reload");
      expect(imported.pluginId).toBe("assets");
      expect(imported.path).toBe("assets/pixel.png");

      await fetch(`http://127.0.0.1:${server.port}/__nova_api/assets/remove`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: "assets/pixel.png" }),
      });
      deadline = Date.now() + 5000;
      while (Date.now() < deadline && !messages.some((m) => m.action === "remove")) {
        await new Promise((r) => setTimeout(r, 50));
      }
      const removed = messages.find((m) => m.action === "remove")!;
      expect(removed).toBeDefined();
      expect(removed.path).toBe("assets/pixel.png");
    } finally {
      es.close();
    }
  });
});
