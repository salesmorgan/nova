import { describe, it, expect, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ProdServer, streamSsrResponse, ProjectPipeline } from "@nova/web-engine";

/**
 * F-11 v4: out-of-order streaming SSR. The shell (the entry page with the
 * route registry, but no inline templates) is emitted first; each route
 * fragment then flows as its own chunk the moment its render finishes -
 * completion order, not route order.
 */

const dirs: string[] = [];
const servers: ProdServer[] = [];

function project(routes?: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nova-ssr-stream-"));
  dirs.push(dir);
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  const manifest: Record<string, unknown> = {
    name: "SsrStream",
    version: "0.1.0",
    schemaVersion: 1,
    entry: "src/index.nv",
  };
  if (routes) manifest.routes = routes;
  fs.writeFileSync(path.join(dir, "nova.project.json"), JSON.stringify(manifest));
  fs.writeFileSync(path.join(dir, "src", "index.nv"), 'component App { render { view { text(content: "Home") } } }');
  if (routes) {
    fs.writeFileSync(path.join(dir, "src", "About.nv"), 'component About { render { view { text(content: "About page") } } }');
    fs.writeFileSync(path.join(dir, "src", "Contact.nv"), 'component Contact { render { view { text(content: "Contact page") } } }');
  }
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("F-11 v4: out-of-order streaming SSR", () => {
  it("emits the shell first, then every route fragment as a stream chunk", async () => {
    const dir = project({ "/about": "src/About.nv", "/contact": "src/Contact.nv" });
    const chunks: string[] = [];
    for await (const chunk of streamSsrResponse(dir)) {
      chunks.push(chunk);
    }

    expect(chunks.length).toBe(3);
    const shell = chunks[0];
    // The shell is a complete page with the route registry and the shim...
    expect(shell).toContain("Home");
    expect(shell).toContain("window.__nova_routes=");
    expect(shell).toContain("__nova_stream_fragment");
    // ...but it carries no inline route templates: they arrive later.
    expect(shell).not.toContain("<template data-nova-route=");

    const fragments = chunks.slice(1);
    const bodies = fragments.join("\n");
    expect(fragments.every((chunk) => chunk.startsWith("<script>__nova_stream_fragment("))).toBe(true);
    expect(bodies).toContain("About page");
    expect(bodies).toContain("Contact page");
    expect(bodies).toContain("/about");
    expect(bodies).toContain("/contact");
  });

  it("renders the route page for a request URL, not the default entry", async () => {
    const dir = project({ "/about": "src/About.nv" });
    const chunks: string[] = [];
    for await (const chunk of streamSsrResponse(dir, "/about")) chunks.push(chunk);
    expect(chunks[0]).toContain("About page");
    expect(chunks[0]).toContain("window.__nova_routes=");
  });

  it("a project without routes streams just the shell", async () => {
    const dir = project();
    const chunks: string[] = [];
    for await (const chunk of streamSsrResponse(dir)) chunks.push(chunk);
    expect(chunks.length).toBe(1);
    expect(chunks[0]).toContain("Home");
    expect(chunks[0]).not.toContain("__nova_stream_fragment(");
  });

  it("the pipeline result records the streamed fragments like a normal build", async () => {
    const dir = project({ "/about": "src/About.nv" });
    const result = await ProjectPipeline.runAsync(dir, {
      enableStudioBridge: false,
      streamRoutes: {
        onShell: () => {},
        onFragment: () => {},
      },
    });
    expect(result.success).toBe(true);
    expect(result.routeFragmentInputs?.["/about"]?.html).toContain("About page");
    // The returned html stays the un-routed page: delivery went through the hooks.
    expect(result.html).not.toContain("<template data-nova-route=");
  });

  it("ProdServer streams progressively: shell bytes before fragment bytes, no content-length", async () => {
    const dir = project({ "/about": "src/About.nv", "/contact": "src/Contact.nv" });
    const staticRoot = fs.mkdtempSync(path.join(process.env.TEMP || ".", "nova-ssr-root-"));
    dirs.push(staticRoot);
    const server = new ProdServer(staticRoot, {
      ssrRoutes: [
        {
          pattern: "/*",
          render: () => {
            throw new Error("the string render must not be used when stream is set");
          },
          stream: (urlPath: string) => streamSsrResponse(dir, urlPath),
        },
      ],
      silent: true,
    });
    const port = await server.start(0);
    servers.push(server);

    const res = await fetch(`http://127.0.0.1:${port}/about`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-length")).toBeNull();
    expect(res.headers.get("content-type")).toContain("text/html");
    const body = await res.text();

    // The shell (About page) precedes every fragment chunk in the byte stream.
    const shellAt = body.indexOf("About page");
    const aboutFragment = body.indexOf("__nova_stream_fragment(");
    const contactAt = body.indexOf("Contact page");
    expect(shellAt).toBeGreaterThanOrEqual(0);
    expect(aboutFragment).toBeGreaterThan(shellAt);
    expect(contactAt).toBeGreaterThan(aboutFragment);

    // HEAD is answered without a body.
    const head = await fetch(`http://127.0.0.1:${port}/about`, { method: "HEAD" });
    expect(head.status).toBe(200);
  });

  it("a failed stream before the first chunk is a 500", async () => {
    const staticRoot = fs.mkdtempSync(path.join(process.env.TEMP || ".", "nova-ssr-root-"));
    dirs.push(staticRoot);
    const server = new ProdServer(staticRoot, {
      ssrRoutes: [
        {
          pattern: "/*",
          render: async () => "unused",
          stream: async function* () {
            throw new Error("boom");
          },
        },
      ],
      silent: true,
    });
    const port = await server.start(0);
    servers.push(server);
    const res = await fetch(`http://127.0.0.1:${port}/`);
    expect(res.status).toBe(500);
    expect(await res.text()).toContain("SSR render failed");
  });
});
