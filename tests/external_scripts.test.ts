import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { Tokenizer, Parser } from "@nova/language";
import { validateProjectManifest, type NovaProjectManifest } from "@nova/project-model";
import { WebCompiler, buildPreviewCsp, DevServer } from "@nova/web-engine";

let dir = "";

function tmpProject(manifestExtras: Record<string, unknown>): string {
  const root = path.join(process.cwd(), `tmp-extlib-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "nova.project.json"),
    JSON.stringify(
      { name: "ExtLib", version: "0.1.0", schemaVersion: 1, entry: "src/index.nv", ...manifestExtras },
      null,
      2
    )
  );
  fs.writeFileSync(
    path.join(root, "src", "index.nv"),
    'component App { render { view { text(content: "hi") } } }'
  );
  return root;
}

function parse(src: string) {
  return new Parser(new Tokenizer(src).tokenize(), "App.nv", 1, 1).parse();
}

function compileWith(manifest: Partial<NovaProjectManifest>, src = 'component App { render { view { text(content: "hi") } } }') {
  const compiler = new WebCompiler();
  return compiler.compileToHtml(parse(src).root!, {
    scripts: manifest.settings?.scripts,
    enableReactivity: false,
  } as never);
}

beforeEach(() => {
  dir = "";
});

afterEach(() => {
  if (dir && fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("F-81: the script element", () => {
  it("renders an external script with its attributes", () => {
    const html = compileWith(
      {},
      'component App { render { view { script(src: "https://cdn.example.com/chart.umd.js", defer: "true") {} } } }'
    );
    expect(html).toContain('<script src="https://cdn.example.com/chart.umd.js" defer="true"></script>');
  });

  it("renders inline script content raw, not escaped", () => {
    const html = compileWith(
      {},
      'component App { render { view { script(content: "if (window.Chart) { window.Chart.register(1 < 2); }") {} } } }'
    );
    expect(html).toContain("<script>");
    expect(html).toContain("window.Chart.register(1 < 2);");
    expect(html).not.toContain("1 &lt; 2");
  });

  it("refuses a javascript: src", () => {
    const html = compileWith(
      {},
      'component App { render { view { script(src: "javascript:alert(1)") {} } } }'
    );
    expect(html).toContain('src="#"');
    expect(html).not.toContain("alert(1)");
  });

  it("stays out of the interpolable element paths (element children are ignored)", () => {
    const html = compileWith(
      {},
      'component App { render { view { script(src: "https://cdn.example.com/x.js") { text(content: "nope") } } } }'
    );
    expect(html).toContain('<script src="https://cdn.example.com/x.js"></script>');
    expect(html).not.toContain("nope");
  });
});

describe("F-81: the manifest scripts", () => {
  it("accepts https and root-relative sources with options", () => {
    const result = validateProjectManifest({
      name: "X",
      version: "0.1.0",
      schemaVersion: 1,
      entry: "src/index.nv",
      settings: {
        scripts: [
          { src: "https://cdn.jsdelivr.net/npm/chart.js", integrity: "sha384-abc", crossorigin: "anonymous" },
          { src: "/libs/my-widget.js", placement: "body", defer: true },
        ],
      },
    });
    expect(result.valid).toBe(true);
  });

  it("rejects non-https URLs, odd paths and bad options", () => {
    const base = { name: "X", version: "0.1.0", schemaVersion: 1, entry: "src/index.nv" };
    const bad: unknown[] = [
      { src: "http://cdn.example.com/x.js" },
      { src: "libs/app.js" },
      { src: "javascript:alert(1)" },
      { src: "https://ok.example.com/x.js", placement: "footer" },
      { src: "https://ok.example.com/x.js", integrity: "md5-nope" },
      { src: "https://ok.example.com/x.js", crossorigin: "yes" },
      "just-a-string",
    ];
    for (const scripts of bad) {
      const result = validateProjectManifest({ ...base, settings: { scripts: [scripts] } });
      expect(result.valid, JSON.stringify(scripts)).toBe(false);
    }
  });

  it("injects the manifest scripts into the compiled page (head by default, body on request)", () => {
    const compiler = new WebCompiler();
    const html = compiler.compileToHtml(parse('component App { render { view { text(content: "hi") } } }').root!, {
      scripts: [
        { src: "https://cdn.example.com/chart.umd.js" },
        { src: "/libs/widget.js", placement: "body", defer: true },
      ],
      enableReactivity: false,
    } as never);
    const head = html.slice(0, html.indexOf("</head>"));
    expect(head).toContain('<script src="https://cdn.example.com/chart.umd.js"></script>');
    expect(head).not.toContain("widget.js");
    const body = html.slice(html.indexOf("</head>"));
    expect(body).toContain('<script src="/libs/widget.js" defer></script>');
    // The library loads before Nova's own runtime.
    expect(body.indexOf("widget.js")).toBeLessThan(body.indexOf("__nova"));
  });

  it("extends the preview CSP with the script hosts", () => {
    const csp = buildPreviewCsp({
      settings: { csp: { scriptSrc: ["https://cdn.example.com"] } },
    } as never);
    expect(csp).toContain("script-src 'self' 'unsafe-inline' https://cdn.example.com");
    // And without a declaration the page loads no external script.
    expect(buildPreviewCsp()).toContain("script-src 'self' 'unsafe-inline'");
  });
});

describe("F-81: the dev server serves the manifest scripts", () => {
  it("injects the scripts into the served preview and extends the CSP header", async () => {
    dir = tmpProject({
      settings: {
        scripts: [{ src: "https://cdn.example.com/chart.umd.js", defer: true }],
        csp: { scriptSrc: ["https://cdn.example.com"] },
      },
    });
    const server = new DevServer();
    const port = await server.start(path.join(dir, "src", "index.nv"), 0);
    try {
      const res = await fetch(`http://127.0.0.1:${port}/`);
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain('<script src="https://cdn.example.com/chart.umd.js" defer></script>');
      const csp = res.headers.get("content-security-policy") || "";
      expect(csp).toContain("https://cdn.example.com");
    } finally {
      await server.stop();
    }
  });

  it("serves a project-hosted library from the assets directory", async () => {
    dir = tmpProject({ settings: { scripts: [{ src: "/assets/libs/widget.js" }] } });
    fs.mkdirSync(path.join(dir, "assets", "libs"), { recursive: true });
    fs.writeFileSync(path.join(dir, "assets", "libs", "widget.js"), "window.__widgetLoaded = true;");
    const server = new DevServer();
    const port = await server.start(path.join(dir, "src", "index.nv"), 0);
    try {
      const lib = await fetch(`http://127.0.0.1:${port}/assets/libs/widget.js`);
      expect(lib.status).toBe(200);
      expect(await lib.text()).toContain("__widgetLoaded");
      const page = await (await fetch(`http://127.0.0.1:${port}/`)).text();
      expect(page).toContain('<script src="/assets/libs/widget.js"></script>');
    } finally {
      await server.stop();
    }
  });
});
