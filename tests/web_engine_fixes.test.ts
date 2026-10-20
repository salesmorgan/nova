import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { DevServer, PipelineScheduler, ProjectPipeline, sanitizeCssPropertyName, renderStudioHtml } from "@nova/web-engine";

const WORKER_SCRIPT = path.resolve("packages/web-engine/dist/pipeline.worker.js");
const workerAvailable = fs.existsSync(WORKER_SCRIPT);

function tmpProject(name: string, components = 2): string {
  const dir = path.join(
    process.cwd(),
    `tmp-webengine-fix-${name}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
  );
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "nova.project.json"),
    JSON.stringify({ name: "Fix", version: "0.1.0", schemaVersion: 1, entry: "src/index.nv" })
  );
  for (let i = 0; i < components; i++) {
    fs.writeFileSync(
      path.join(dir, "src", `Comp${i}.nv`),
      `component Comp${i} { render { view(class: "c${i}") { text(content: "hi ${i}") } } }`
    );
  }
  fs.writeFileSync(
    path.join(dir, "src", "index.nv"),
    `component App { render { view { ${Array.from({ length: components }, (_, i) => `Comp${i}()`).join(" ")} } } }`
  );
  return dir;
}

const describeWorker = workerAvailable ? describe : describe.skip;

describeWorker("web-engine fixes: the scheduler always answers its callers", () => {
  it("re-runs the job in-process when the worker dies", async () => {
    const dir = tmpProject("crash");
    // A worker that dies immediately.
    const crashScript = path.join(dir, "crash-worker.js");
    fs.writeFileSync(crashScript, "process.exit(3);\n");
    try {
      const scheduler = new PipelineScheduler({
        workerScript: crashScript,
        inlineRunner: (projectDir, options) => ProjectPipeline.runAsync(projectDir, options),
      });
      const result = await scheduler.run(dir, { projectRevision: 1, enableStudioBridge: true });
      expect(result.success).toBe(true);
      expect(result.html).toContain("<!DOCTYPE html>");
      await scheduler.dispose();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 30000);

  it("answers a second caller after the worker died", async () => {
    const dir = tmpProject("crash-twice");
    const crashScript = path.join(dir, "crash-worker.js");
    fs.writeFileSync(crashScript, "process.exit(3);\n");
    try {
      const scheduler = new PipelineScheduler({
        workerScript: crashScript,
        inlineRunner: (projectDir, options) => ProjectPipeline.runAsync(projectDir, options),
      });
      const first = await scheduler.run(dir, { projectRevision: 1, enableStudioBridge: true });
      const second = await scheduler.run(dir, { projectRevision: 2, enableStudioBridge: true });
      expect(first.success).toBe(true);
      expect(second.success).toBe(true);
      await scheduler.dispose();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 30000);

  it("serves concurrent requests for two different routes", async () => {
    const dir = tmpProject("routes", 1);
    fs.writeFileSync(
      path.join(dir, "nova.project.json"),
      JSON.stringify({
        name: "Fix",
        version: "0.1.0",
        schemaVersion: 1,
        entry: "src/index.nv",
        routes: { "/": "src/index.nv", "/about": "src/About.nv" },
      })
    );
    fs.writeFileSync(
      path.join(dir, "src", "About.nv"),
      'component About { render { view { text(content: "about") } } }'
    );
    try {
      const scheduler = new PipelineScheduler({
        workerScript: WORKER_SCRIPT,
        inlineRunner: (projectDir, options) => ProjectPipeline.runAsync(projectDir, options),
      });
      const [root, about] = await Promise.all([
        scheduler.run(dir, { projectRevision: 1, entryFile: "src/index.nv" }),
        scheduler.run(dir, { projectRevision: 1, entryFile: "src/About.nv" }),
      ]);
      expect(root.success).toBe(true);
      expect(about.success).toBe(true);
      await scheduler.dispose();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 30000);

  it("releases the worker without wedging an in-flight job", async () => {
    const dir = tmpProject("release");
    try {
      const scheduler = new PipelineScheduler({
        workerScript: WORKER_SCRIPT,
        inlineRunner: (projectDir, options) => ProjectPipeline.runAsync(projectDir, options),
      });
      const pending = scheduler.run(dir, { projectRevision: 1, enableStudioBridge: true });
      scheduler.releaseWorker();
      const result = await pending;
      expect(result.success).toBe(true);
      // The scheduler stays usable afterwards.
      const next = await scheduler.run(dir, { projectRevision: 2, enableStudioBridge: true });
      expect(next.success).toBe(true);
      await scheduler.dispose();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 30000);
});

describe("web-engine fixes: underscore style properties compile", () => {
  it("translates style_font_size to font-size", () => {
    expect(sanitizeCssPropertyName("font_size")).toBe("font-size");
    expect(sanitizeCssPropertyName("background_color")).toBe("background-color");
    // Injection attempts are still rejected.
    expect(sanitizeCssPropertyName("color:red")).toBeNull();
    expect(sanitizeCssPropertyName("a_b_c")).toBe("a-b-c");
  });

  it("compiles the language quick fix's output (style_font_size)", async () => {
    const { WebCompiler } = await import("@nova/web-engine");
    const { Tokenizer, Parser } = await import("@nova/language");
    const source = 'component App { render { view(style_font_size: "12px") { text(content: "x") } } }';
    const parsed = new Parser(new Tokenizer(source).tokenize(), "x.nv", 1, 1).parse();
    const html = new WebCompiler().compileToHtml(parsed.root!, { title: "t" });
    expect(html).toContain("font-size: 12px");
  });
});

describe("web-engine fixes: the Studio route map is JS-escaped", () => {
  it("does not HTML-escape a file name into a script context", () => {
    const html = renderStudioHtml("My App", "A&B'C.nv");
    // The route map lives in a script: HTML entities are not decoded there, so
    // the value must be a JavaScript string literal, not an HTML-escaped one.
    const routeLine = /let projectRoutes = \{ '\/': .*?\};/.exec(html);
    expect(routeLine).not.toBeNull();
    expect(routeLine![0]).not.toContain("&amp;");
    expect(routeLine![0]).not.toContain("&#39;");
    const literal = /: ("(?:[^"\\]|\\.)*") \};/.exec(routeLine![0]);
    expect(literal).not.toBeNull();
    expect(JSON.parse(literal![1]) as string).toBe("A&B'C.nv");
  });
});

describe("web-engine fixes: DevServer preview requests never hang", () => {
  let dir = "";
  let server: DevServer;
  const portCounter = { next: 3561 };
  let port = 0;

  beforeEach(async () => {
    dir = tmpProject("devserver", 3);
    server = new DevServer();
    port = portCounter.next++;
    await server.start(path.join(dir, "src", "index.nv"), port);
  });

  afterEach(async () => {
    await server.stop();
    if (dir && fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  });

  it("answers repeated preview requests even when the worker is released in between", async () => {
    for (let i = 0; i < 3; i++) {
      const res = await fetch(`http://127.0.0.1:${port}/`);
      expect(res.status).toBe(200);
      await res.text();
      // Simulate the memory governor releasing the worker between requests.
      server.getAnalysisScheduler();
      (server as unknown as { pipelineScheduler: { releaseWorker(): void } }).pipelineScheduler.releaseWorker();
    }
  }, 30000);
});
