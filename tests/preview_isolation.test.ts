import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { DevServer } from "@nova/web-engine";

/** The User-Agent of a real browser (a local tool does not send one). */
const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36";

let dir = "";
let server: DevServer;
let port = 0;

function makeProject(): string {
  const root = path.join(
    process.cwd(),
    `tmp-preview-isolation-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
  );
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.mkdirSync(path.join(root, "assets"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "nova.project.json"),
    JSON.stringify({ name: "Isolation", version: "0.1.0", schemaVersion: 1, entry: "src/index.nv" })
  );
  fs.writeFileSync(
    path.join(root, "src", "index.nv"),
    'component App { render { view { text(content: "hi") } } }'
  );
  return root;
}

function base(): string {
  return `http://127.0.0.1:${port}`;
}

/** A request as a browser would send it from the given page. */
function browserHeaders(referer?: string): Record<string, string> {
  const headers: Record<string, string> = {
    "User-Agent": BROWSER_UA,
    "Sec-Fetch-Mode": "cors",
    "Sec-Fetch-Dest": "empty",
    "Sec-Fetch-Site": "same-origin",
  };
  if (referer !== undefined) headers["Referer"] = referer;
  return headers;
}

beforeEach(async () => {
  dir = makeProject();
  server = new DevServer();
  port = await server.start(path.join(dir, "src", "index.nv"), 0);
});

afterEach(async () => {
  await server.stop();
  if (dir && fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("SEC-04: the preview may not use Nova's API", () => {
  it("refuses a browser request that comes from the previewed page", async () => {
    const res = await fetch(`${base()}/__nova_api/source`, {
      headers: browserHeaders(`${base()}/`),
    });
    expect(res.status).toBe(403);
    const body = (await res.json()) as any;
    expect(body.success).toBe(false);
  });

  it("refuses a browser request that hid its Referer", async () => {
    // A page can ask for the Referer not to be sent (`referrerPolicy:
    // "no-referrer"`), so such a request cannot be attributed to the Studio.
    const res = await fetch(`${base()}/__nova_api/source`, { headers: browserHeaders() });
    expect(res.status).toBe(403);
  });

  it("refuses a browser request from another route of the app", async () => {
    const res = await fetch(`${base()}/__nova_api/source`, {
      headers: browserHeaders(`${base()}/some/route`),
    });
    expect(res.status).toBe(403);
  });

  it("refuses the preview when it tries to write the source", async () => {
    const res = await fetch(`${base()}/__nova_api/source`, {
      method: "POST",
      headers: { ...browserHeaders(`${base()}/`), "Content-Type": "application/json" },
      body: JSON.stringify({ source: "component Evil { }" }),
    });
    expect(res.status).toBe(403);

    // The file was not touched.
    const source = fs.readFileSync(path.join(dir, "src", "index.nv"), "utf-8");
    expect(source).toContain("text(content:");
  });

  it("accepts the Studio", async () => {
    for (const studioPath of ["/__nova_studio", "/studio"]) {
      const res = await fetch(`${base()}/__nova_api/source`, {
        headers: browserHeaders(`${base()}${studioPath}`),
      });
      expect(res.status, `the Studio at ${studioPath} must be allowed`).toBe(200);
    }
  });

  it("accepts a local tool (the CLI, curl, a test) that is not a browser", async () => {
    // Node's fetch is not a browser: it does not claim to be one, so it is
    // not the preview either.
    const res = await fetch(`${base()}/__nova_api/source`);
    expect(res.status).toBe(200);
  });

  it("refuses an origin that is not the server's own", async () => {
    // Another local server on another port is loopback, but it is not Nova:
    // it must not be able to use the API.
    const res = await fetch(`${base()}/__nova_api/source`, {
      headers: { Origin: "http://127.0.0.1:3999" },
    });
    expect(res.status).toBe(403);
  });

  it("refuses the desktop shell's own protocol", async () => {
    // The shell's pages have the origin `tauri://localhost` - it is loopback
    // by name, but it is not the dev server.
    const res = await fetch(`${base()}/__nova_api/source`, {
      headers: { Origin: "tauri://localhost" },
    });
    expect(res.status).toBe(403);
  });

  it("accepts the server's own origin", async () => {
    const res = await fetch(`${base()}/__nova_api/source`, {
      headers: { Origin: base() },
    });
    expect(res.status).toBe(200);
  });
});

describe("SEC-04: the pages are locked down", () => {
  it("serves the preview with a content security policy", async () => {
    const res = await fetch(`${base()}/`);
    expect(res.status).toBe(200);

    const csp = res.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("base-uri 'none'");
    // The compiled app needs inline scripts and styles, but never eval.
    expect(csp).toContain("script-src 'self' 'unsafe-inline'");
    expect(csp).not.toContain("unsafe-eval");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("referrer-policy")).toBe("same-origin");
  });

  it("serves the Studio with a content security policy and refuses framing", async () => {
    const res = await fetch(`${base()}/__nova_studio`);
    expect(res.status).toBe(200);

    const csp = res.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("frame-ancestors 'self'");
    expect(res.headers.get("x-frame-options")).toBe("SAMEORIGIN");
  });

  it("sandboxes the preview frame", async () => {
    const res = await fetch(`${base()}/__nova_studio`);
    const html = await res.text();
    const iframe = /<iframe id="preview-frame"[^>]*>/.exec(html);
    expect(iframe).toBeTruthy();
    // The preview may run scripts and keep its origin (the Studio has to be
    // able to inspect it), but it may not open windows or navigate the top.
    expect(iframe![0]).toContain('sandbox="');
    expect(iframe![0]).toContain("allow-scripts");
    expect(iframe![0]).not.toContain("allow-popups");
    expect(iframe![0]).not.toContain("allow-top-navigation");
  });
});
