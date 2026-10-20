import * as fs from "node:fs";
import * as path from "node:path";
import * as http from "node:http";
import { describe, it, expect, afterEach } from "vitest";
import type { ElementNode } from "@nova/project-model";import {
  DevServer,
  WebCompiler,
  assertPathInside,
  atomicWriteFileSync,
  sanitizeAttributeName,
  sanitizeAttributeValue,
  sanitizeCssPropertyName,
  sanitizeCssValue,
} from "@nova/web-engine";

const createdDirs: string[] = [];
const activeServers: DevServer[] = [];

function tmpDir(prefix: string): string {
  const dir = path.join(
    process.cwd(),
    `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`
  );
  fs.mkdirSync(dir, { recursive: true });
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

function httpGet(
  port: number,
  requestPath: string,
  headers: Record<string, string> = {}
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, path: requestPath, method: "GET", headers },
      (res) => {
        let body = "";
        res.setEncoding("utf-8");
        res.on("data", (chunk) => {
          body += chunk;
        });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      }
    );
    req.on("error", reject);
    req.end();
  });
}

function writeProject(baseDir: string): void {
  fs.mkdirSync(path.join(baseDir, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(baseDir, "nova.project.json"),
    JSON.stringify({ name: "SecTest", version: "0.1.0", schemaVersion: 1, entry: "src/index.nv" }),
    "utf-8"
  );
  fs.writeFileSync(
    path.join(baseDir, "src", "index.nv"),
    `component App {\n  render {\n    view(class: "app") {\n      text(content: "hi")\n    }\n  }\n}\n`,
    "utf-8"
  );
}

describe("Filesystem confinement (assertPathInside)", () => {
  it("allows paths inside the project root", () => {
    const base = tmpDir("sec-base");
    fs.mkdirSync(path.join(base, "src"), { recursive: true });
    const resolved = assertPathInside(base, "src/index.nv", "Source");
    expect(resolved.startsWith(fs.realpathSync(base))).toBe(true);
  });

  it("rejects path traversal with ../", () => {
    const base = tmpDir("sec-base");
    expect(() => assertPathInside(base, "../outside.txt", "Source")).toThrow();
  });

  it("rejects absolute paths outside the project root", () => {
    const base = tmpDir("sec-base");
    const outside = path.resolve(base, "..", "outside-secret.txt");
    expect(() => assertPathInside(base, outside, "Source")).toThrow();
  });

  it("rejects a symlinked target that escapes the project root", () => {
    const base = tmpDir("sec-base");
    const outside = tmpDir("sec-outside");
    fs.writeFileSync(path.join(outside, "secret.txt"), "top secret", "utf-8");

    const linkPath = path.join(base, "escape-link");
    let linked = true;
    try {
      fs.symlinkSync(outside, linkPath, process.platform === "win32" ? "junction" : "dir");
    } catch {
      linked = false;
    }

    if (!linked) {
      // Symlink creation is unavailable in this environment; nothing to assert.
      expect(true).toBe(true);
      return;
    }

    expect(() => assertPathInside(base, "escape-link/secret.txt", "Source")).toThrow();
  });
});

describe("Atomic file writes", () => {
  it("writes, overwrites and leaves no temporary files behind", () => {
    const base = tmpDir("sec-atomic");
    const target = path.join(base, "nested", "file.nv");

    atomicWriteFileSync(target, "first");
    expect(fs.readFileSync(target, "utf-8")).toBe("first");

    atomicWriteFileSync(target, "second");
    expect(fs.readFileSync(target, "utf-8")).toBe("second");

    const leftovers = fs.readdirSync(path.dirname(target)).filter((f) => f.endsWith(".tmp"));
    expect(leftovers).toEqual([]);
  });
});

describe("Attribute & URL sanitizers", () => {
  it("blocks inline event handler attribute names", () => {
    expect(sanitizeAttributeName("onclick")).toBeNull();
    expect(sanitizeAttributeName("OnMouseOver")).toBeNull();
    expect(sanitizeAttributeName("href")).toBe("href");
    expect(sanitizeAttributeName("data-id")).toBe("data-id");
    expect(sanitizeAttributeName("bad name")).toBeNull();
    expect(sanitizeAttributeName("1nope")).toBeNull();
  });

  it("neutralizes dangerous URL schemes", () => {
    expect(sanitizeAttributeValue("href", "javascript:alert(1)")).toBe("#");
    expect(sanitizeAttributeValue("href", "JaVaScRiPt:alert(1)")).toBe("#");
    expect(sanitizeAttributeValue("href", "vbscript:msgbox(1)")).toBe("#");
    expect(sanitizeAttributeValue("href", "file:///etc/passwd")).toBe("#");
    expect(sanitizeAttributeValue("href", "java\nscript:alert(1)")).toBe("#");
    expect(sanitizeAttributeValue("src", "data:text/html,<script>alert(1)</script>")).toBe("#");
    expect(sanitizeAttributeValue("src", "data:image/svg+xml,<svg onload=alert(1)>")).toBe("#");
  });

  it("keeps safe URLs (escaped) and raster data URIs", () => {
    expect(sanitizeAttributeValue("href", "https://example.com/a?b=1&c=2")).toBe(
      "https://example.com/a?b=1&amp;c=2"
    );
    const raster = sanitizeAttributeValue("src", "data:image/png;base64,iVBORw0KGgo=");
    expect(raster.startsWith("data:image/png")).toBe(true);
  });

  it("strips event handler values entirely", () => {
    expect(sanitizeAttributeValue("onclick", "steal()")).toBe("");
  });
});

describe("CSS sanitizers", () => {
  it("enforces a strict property-name grammar", () => {
    expect(sanitizeCssPropertyName("color")).toBe("color");
    expect(sanitizeCssPropertyName("backgroundColor")).toBe("background-color");
    expect(sanitizeCssPropertyName("bad name")).toBeNull();
    expect(sanitizeCssPropertyName("a;b")).toBeNull();
    expect(sanitizeCssPropertyName("--custom-prop")).toBeNull();
  });

  it("neutralizes dangerous CSS values", () => {
    expect(sanitizeCssValue("url(javascript:alert(1))")).toBe("inherit");
    expect(sanitizeCssValue("expression(alert(1))")).toBe("inherit");
    expect(sanitizeCssValue("javascript:alert(1)")).toBe("inherit");
  });

  it("strips declaration breakouts from CSS values", () => {
    const value = sanitizeCssValue("red; } body { display: none");
    expect(value).not.toContain(";");
    expect(value).not.toContain("}");
    expect(value).not.toContain("{");
  });
});

describe("Compiler output is safe", () => {
  it("never emits inline handlers or javascript: URLs", () => {
    const node: ElementNode = {
      id: "root",
      tag: "view",
      attributes: {
        href: "javascript:alert(1)",
        onclick: "steal()",
        title: '"><script>alert(1)</script>',
      },
      styles: { color: "red", background: "url(javascript:alert(1))" },
      children: ["hello"],
    };

    const compiler = new WebCompiler();
    const html = compiler.compileToHtml(node);

    expect(html).not.toContain("javascript:");
    expect(html).not.toContain("onclick=");
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).toContain("&quot;");
  });
});

describe("Dev server boundary", () => {
  it("binds to loopback and rejects untrusted Host and Origin headers", async () => {
    const projectDir = tmpDir("sec-server");
    writeProject(projectDir);

    const server = new DevServer();
    activeServers.push(server);
    const port = await server.start(projectDir, 0);

    const ok = await httpGet(port, "/");
    expect(ok.status).toBe(200);

    const badHost = await httpGet(port, "/", { Host: "evil.example.com" });
    expect(badHost.status).toBe(403);
    expect(badHost.body).toContain("Invalid Host header");

    const badOrigin = await httpGet(port, "/", { Origin: "https://evil.example.com" });
    expect(badOrigin.status).toBe(403);
    expect(badOrigin.body).toContain("Untrusted Origin");
  });
});
