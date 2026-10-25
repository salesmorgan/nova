import { describe, it, expect, afterEach } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { analyze3dFile, assetKindForExtension, importAsset } from "@nova/assets";
import { mediaModelProject, mediaModelOptimizeProject, mediaCutoutProject } from "@nova/cli";
import {
  WebCompiler,
  DevServer,
  ProjectPipeline,
  processMediaToAsset,
} from "@nova/web-engine";
import {
  registerBackgroundRemovalAdapter,
  listBackgroundRemovalAdapters,
} from "@nova/media";
import { Tokenizer, Parser, NOVA_ELEMENT_TAGS } from "@nova/language";

let dirs: string[] = [];

function tmpProject(): string {
  const root = path.join(
    process.cwd(),
    `tmp-model-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
  );
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "nova.project.json"),
    JSON.stringify({ name: "Models", version: "0.1.0", schemaVersion: 1, entry: "src/index.nv" })
  );
  fs.writeFileSync(
    path.join(root, "src", "index.nv"),
    'component App { render { view { text(content: "hi") } } }'
  );
  dirs.push(root);
  return root;
}

afterEach(() => {
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
  dirs = [];
});

/** A minimal, structurally valid GLB: header + one JSON chunk. */
function makeGlb(assetVersion = "2.0"): Uint8Array {
  const json = JSON.stringify({ asset: { version: assetVersion }, scene: 0 });
  const header = Buffer.alloc(12);
  header.write("glTF", 0, "ascii");
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(12 + 8 + Buffer.byteLength(json), 8);
  const chunkHeader = Buffer.alloc(8);
  chunkHeader.writeUInt32LE(Buffer.byteLength(json), 0);
  chunkHeader.write("JSON", 4, "ascii");
  return new Uint8Array(Buffer.concat([header, chunkHeader, Buffer.from(json, "utf8")]));
}

describe("F-56: the 3D model pipeline", () => {
  it("classifies a GLB by its magic bytes and reads the glTF version", () => {
    const analysis = analyze3dFile(makeGlb());
    expect(analysis.format).toBe("glb");
    expect(analysis.recognized).toBe(true);
    expect(analysis.version).toBe(2);
    expect(analysis.assetVersion).toBe("2.0");
    expect(analysis.bytes).toBeGreaterThan(12);
  });

  it("classifies glTF JSON documents", () => {
    const json = Buffer.from(JSON.stringify({ asset: { version: "2.0" } }), "utf8");
    const analysis = analyze3dFile(new Uint8Array(json));
    expect(analysis.format).toBe("gltf-json");
    expect(analysis.recognized).toBe(true);
  });

  it("classifies KTX 2.0 textures", () => {
    const bytes = new Uint8Array([0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb, 0, 0, 0, 0]);
    const analysis = analyze3dFile(bytes);
    expect(analysis.format).toBe("ktx2");
    expect(analysis.recognized).toBe(true);

    const rerun = analyze3dFile(new Uint8Array(Buffer.from(JSON.stringify({ asset: { version: "1.0" } }))));
    expect(rerun.recognized).toBe(false);
    expect(rerun.format).toBe("unknown");
  });

  it("refuses a truncated or random file as a 3D container", () => {
    const bytes = new Uint8Array(Buffer.from("random noise that is definitely not a model", "utf8"));
    const analysis = analyze3dFile(bytes);
    expect(analysis.recognized).toBe(false);
    expect(analysis.format).toBe("unknown");
  });

  it("stores models under assets/models, hash-addressed", () => {
    const dir = tmpProject();
    const bytes = makeGlb();
    const first = importAsset(dir, "scene.glb", bytes, { subdir: "models" });
    expect(first.created).toBe(true);
    expect(first.path).toMatch(/^assets\/models\/scene.*\.glb$/);
    expect(assetKindForExtension(".glb")).toBe("model");
    expect(assetKindForExtension(".gltf")).toBe("model");
    expect(assetKindForExtension(".ktx2")).toBe("model");
    // importing the same bytes again is a cached no-op
    const second = importAsset(dir, "scene.glb", bytes, { subdir: "models" });
    expect(second.created).toBe(false);
    expect(second.path).toBe(first.path);
  });

  it("`nova media model` stores the file and prints island markup", async () => {
    const dir = tmpProject();
    const source = path.join(dir, "incoming.glb");
    fs.writeFileSync(source, Buffer.from(makeGlb()));
    const result = await mediaModelProject(dir, { source: "incoming.glb" });
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain("Nova model");
    expect(result.output).toContain("Format: glb (version 2)");
    expect(result.output).toMatch(/assets\/models\/incoming.*\.glb/);
    const json = JSON.parse(
      (await mediaModelProject(dir, { source: "incoming.glb", json: true })).output
    ) as { schemaVersion: number; analysis: { format: string }; hash: string };
    expect(json.schemaVersion).toBe(1);
    expect(json.analysis.format).toBe("glb");
    expect(json.hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("`nova media model` refuses a non-model file", async () => {
    const dir = tmpProject();
    const source = path.join(dir, "noise.bin");
    fs.writeFileSync(source, "nothing to see here");
    const result = await mediaModelProject(dir, { source: "noise.bin" });
    expect(result.exitCode).toBe(2);
    expect(result.configError).toContain("Unrecognized 3D container");
  });

  it("`nova media model` requires a source", async () => {
    const dir = tmpProject();
    const result = await mediaModelProject(dir, {});
    expect(result.exitCode).toBe(2);
    expect(result.configError).toContain("requires a source model file");
  });
});

describe("F-54: hosting 3D through islands (three.js)", () => {
  it("scaffolds a Three.js island and leaves an existing one untouched", async () => {
    const dir = tmpProject();
    fs.mkdirSync(path.join(dir, "node_modules", "three"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "nova.project.json"),
      JSON.stringify({
        name: "Models",
        version: "0.1.0",
        schemaVersion: 1,
        entry: "src/index.nv",
      })
    );
    // The template and the wiring are unit-tested; the npm install itself
    // is exercised by the package tests (`nova add` GAP-EXT-01).
    const { scaffoldIslandEntry } = await import("@nova/cli");
    const first = scaffoldIslandEntry(dir, "model-viewer", "three");
    expect(first.file).toBe("src/islands/model-viewer.ts");
    expect(first.existed).toBe(false);
    expect(first.usage).toContain('<widget src="/src/islands/model-viewer.ts"');
    const written = fs.readFileSync(path.join(dir, "src", "islands", "model-viewer.ts"), "utf8");
    expect(written).toContain('import * as THREE from "three"');
    expect(written).toContain("WebGLRenderer");
    expect(written).toContain("export default function mount");

    const again = scaffoldIslandEntry(dir, "model-viewer", "three");
    expect(again.existed).toBe(true);
  });

  it("scaffolds a generic island for any package", async () => {
    const dir = tmpProject();
    const { scaffoldIslandEntry } = await import("@nova/cli");
    const scaffold = scaffoldIslandEntry(dir, "chart", "chart.js");
    expect(scaffold.file).toBe("src/islands/chart.ts");
    const written = fs.readFileSync(path.join(dir, "src", "islands", "chart.ts"), "utf8");
    expect(written).toContain('import ChartJs from "chart.js"');
  });

  it("refuses an invalid island name", async () => {
    const dir = tmpProject();
    const { scaffoldIslandEntry } = await import("@nova/cli");
    expect(scaffoldIslandEntry(dir, "../evil", "three").file).toBeUndefined();
    expect(scaffoldIslandEntry(dir, "bad name!", "three").file).toBeUndefined();
  });
});

function parse(src: string) {
  return new Parser(new Tokenizer(src).tokenize(), "App.nv", 1, 1).parse();
}

/** Install a stub `three` package so the shipped viewer resolves/compiles. */
function installStubThree(dir: string): void {
  const pkgDir = path.join(dir, "node_modules", "three", "build");
  fs.mkdirSync(pkgDir, { recursive: true });
  fs.mkdirSync(path.join(dir, "node_modules", "three", "examples", "jsm", "loaders"), {
    recursive: true,
  });
  fs.writeFileSync(
    path.join(dir, "node_modules", "three", "package.json"),
    JSON.stringify({ name: "three", version: "0.0.0", main: "build/three.module.js" })
  );
  fs.writeFileSync(
    path.join(pkgDir, "three.module.js"),
    [
      // The throw keeps the marker strings in the minified bundle.
      'export const Color = function () { throw new Error("stub-three-installed"); };',
      "export const WebGLRenderer = function () {};",
      "export const Scene = function () {};",
      "export const PerspectiveCamera = function () {};",
      "export const HemisphereLight = function () {};",
      "export const DirectionalLight = function () {};",
      "",
    ].join("\n")
  );
  fs.writeFileSync(
    path.join(dir, "node_modules", "three", "examples", "jsm", "loaders", "GLTFLoader.js"),
    'export const GLTFLoader = function () { throw new Error("stub-gltf-loader"); };\n'
  );
  fs.mkdirSync(path.join(dir, "node_modules", "three", "examples", "jsm", "controls"), {
    recursive: true,
  });
  fs.writeFileSync(
    path.join(dir, "node_modules", "three", "examples", "jsm", "controls", "OrbitControls.js"),
    'export const OrbitControls = function () { throw new Error("stub-orbit-controls"); };\n'
  );
}

const MODEL_PAGE =
  'component App { render { view { model(src: "assets/models/scene.glb", alt: "A dragon") { text(content: "Loading model...") } } } }';

describe("F-54 v2: the model element and the shipped viewer", () => {
  it("is in the element catalog as a div mount", () => {
    expect(NOVA_ELEMENT_TAGS.has("model")).toBe(true);
  });

  it("renders a mount with the marker, not a leaked src attribute", () => {
    const compiler = new WebCompiler();
    const html = compiler.compileToHtml(parse(MODEL_PAGE).root!, {
      enableReactivity: false,
    } as never);
    expect(html).toContain('<div data-nova-model-src="assets/models/scene.glb"');
    expect(html).toContain('role="img"');
    expect(html).toContain('aria-label="A dragon"');
    // The file only reaches the bundler through the marker.
    expect(html).not.toMatch(/\ssrc="assets\/models/);
    // The children are the no-JS fallback.
    expect(html).toContain("Loading model...");
  });

  it("includes the islands runtime on a model page", () => {
    const compiler = new WebCompiler();
    const html = compiler.compileToHtml(parse(MODEL_PAGE).root!, {
      enableReactivity: false,
    } as never);
    expect(html).toContain("__nova_islands_runtime");
  });

  it("bundles the shipped viewer in the dev preview and rewrites the mount", async () => {
    const dir = tmpProject();
    installStubThree(dir);
    fs.mkdirSync(path.join(dir, "assets", "models"), { recursive: true });
    fs.writeFileSync(path.join(dir, "assets", "models", "scene.glb"), Buffer.from(makeGlb()));
    fs.writeFileSync(path.join(dir, "src", "index.nv"), MODEL_PAGE);
    const server = new DevServer();
    const port = await server.start(path.join(dir, "src", "index.nv"), 0);
    try {
      const res = await fetch(`http://127.0.0.1:${port}/`);
      expect(res.status).toBe(200);
      const html = await res.text();
      const match = /assets\/bundles\/nova-model-viewer-[0-9a-f]{12}\.js/.exec(html);
      expect(match).not.toBeNull();
      // The mount carries the model as a prop to the shipped island.
      expect(html).toContain('data-nova-widget-props="{&quot;src&quot;:&quot;/assets/models/scene.glb&quot;}"');
      const bundle = await fetch(`http://127.0.0.1:${port}/${match![0]}`);
      expect(bundle.status).toBe(200);
      const text = await bundle.text();
      expect(text).toContain("stub-three-installed");
      expect(text).toContain("stub-gltf-loader");
    } finally {
      await server.stop();
    }
  });

  it("ships the viewer inside the export artifact", async () => {
    const dir = tmpProject();
    installStubThree(dir);
    fs.mkdirSync(path.join(dir, "assets", "models"), { recursive: true });
    fs.writeFileSync(path.join(dir, "assets", "models", "scene.glb"), Buffer.from(makeGlb()));
    fs.writeFileSync(path.join(dir, "src", "index.nv"), MODEL_PAGE);
    const result = await ProjectPipeline.exportAsync(dir, "dist", {});
    expect(result.success).toBe(true);
    const html = fs.readFileSync(path.join(dir, "dist", "index.html"), "utf8");
    const match = /assets\/bundles\/nova-model-viewer-[0-9a-f]{12}\.js/.exec(html);
    expect(match).not.toBeNull();
    const bundlePath = path.join(dir, "dist", match![0]);
    expect(fs.existsSync(bundlePath)).toBe(true);
  });

  it("keeps the raw marker when three is not installed (a warned fallback)", async () => {
    const dir = tmpProject();
    fs.writeFileSync(path.join(dir, "src", "index.nv"), MODEL_PAGE);
    const result = await ProjectPipeline.exportAsync(dir, "dist", {});
    expect(result.success).toBe(true);
    const html = fs.readFileSync(path.join(dir, "dist", "index.html"), "utf8");
    // Without three the bundling of the shipped viewer fails: the page keeps
    // the fallback the element carries, and the export reports it as a
    // warning (not a failure).
    expect(html).toContain("data-nova-model-src");
    expect((result.warnings ?? []).some((w) => /Island bundling skipped/.test(w))).toBe(true);
  });
});

const MODEL_CONTROLS_PAGE =
  'component App { render { view { model(src: "assets/models/scene.glb", background: "#330044", camera: "[0, 2, 5]", fov: "55", controls: "true", autorotate: "2", spin: "false") { text(content: "Loading model...") } } } }';

describe("F-54 v2: the model viewer controls", () => {
  it("emits the viewer options as one JSON attribute on the mount", () => {
    const compiler = new WebCompiler();
    const html = compiler.compileToHtml(parse(MODEL_CONTROLS_PAGE).root!, {
      enableReactivity: false,
    } as never);
    const match = /data-nova-model-opts="([^"]*)"/.exec(html);
    expect(match).not.toBeNull();
    const opts = JSON.parse(
      match![1].replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    );
    expect(opts).toEqual({
      camera: [0, 2, 5],
      fov: 55,
      controls: true,
      autorotate: 2,
      spin: false,
    });
  });

  it("drops malformed viewer options instead of poisoning the attribute", () => {
    const compiler = new WebCompiler();
    const html = compiler.compileToHtml(
      parse(
        'component App { render { view { model(src: "m.glb", camera: "[1, 2]", fov: "-4", spin: "maybe") } } }'
      ).root!,
      { enableReactivity: false } as never
    );
    const match = /data-nova-model-opts="([^"]*)"/.exec(html);
    expect(match).not.toBeNull();
    expect(match![1]).not.toContain("camera");
    expect(match![1]).not.toContain("fov");
    // "maybe" is not a falsy keyword, so spin stays whatever the attr said.
    expect(match![1]).toContain("spin");
  });

  it("emits no options attribute without viewer attrs (v1 compat)", () => {
    const compiler = new WebCompiler();
    const html = compiler.compileToHtml(parse(MODEL_PAGE).root!, { enableReactivity: false } as never);
    expect(html).not.toContain("data-nova-model-opts");
  });

  it("serves viewer options through the dev preview into the widget props", async () => {
    const dir = tmpProject();
    installStubThree(dir);
    fs.mkdirSync(path.join(dir, "assets", "models"), { recursive: true });
    fs.writeFileSync(path.join(dir, "assets", "models", "scene.glb"), Buffer.from(makeGlb()));
    fs.writeFileSync(path.join(dir, "src", "index.nv"), MODEL_CONTROLS_PAGE);
    const server = new DevServer();
    const port = await server.start(path.join(dir, "src", "index.nv"), 0);
    try {
      const res = await fetch(`http://127.0.0.1:${port}/`);
      expect(res.status).toBe(200);
      const html = await res.text();
      // The background rides along (the fix: it used to be emitted but never
      // consumed) and the options merge into the widget props.
      const propsMatch = /data-nova-widget-props="([^"]*)"/.exec(html);
      expect(propsMatch).not.toBeNull();
      const props = propsMatch![1].replace(/&quot;/g, '"').replace(/\\u003c/g, "<");
      const parsed = JSON.parse(props);
      expect(parsed).toEqual({
        src: "/assets/models/scene.glb",
        background: "#330044",
        camera: [0, 2, 5],
        fov: 55,
        controls: true,
        autorotate: 2,
        spin: false,
      });
      // The bundled viewer hosts the orbit controls.
      const bundleMatch = /assets\/bundles\/nova-model-viewer-[0-9a-f]{12}\.js/.exec(html);
      expect(bundleMatch).not.toBeNull();
      const bundle = await fetch(`http://127.0.0.1:${port}/${bundleMatch![0]}`);
      const bundleText = await bundle.text();
      expect(bundleText).toContain("stub-orbit-controls");
      expect(bundleText).toContain("stub-gltf-loader");
    } finally {
      await server.stop();
    }
  });

  it("ships the controlled viewer through the export artifact", async () => {
    const dir = tmpProject();
    installStubThree(dir);
    fs.mkdirSync(path.join(dir, "assets", "models"), { recursive: true });
    fs.writeFileSync(path.join(dir, "assets", "models", "scene.glb"), Buffer.from(makeGlb()));
    fs.writeFileSync(path.join(dir, "src", "index.nv"), MODEL_CONTROLS_PAGE);
    const result = await ProjectPipeline.exportAsync(dir, "dist", {});
    expect(result.success).toBe(true);
    const html = fs.readFileSync(path.join(dir, "dist", "index.html"), "utf8");
    expect(html).toContain("data-nova-model-opts");
    const bundlePath = path.join(dir, "dist", "assets", "bundles");
    const bundle = fs.readFileSync(
      path.join(bundlePath, /assets\/bundles\/(nova-model-viewer-[0-9a-f]{12}\.js)/.exec(html)![1])
    );
    expect(Buffer.from(bundle).toString("utf8")).toContain("stub-orbit-controls");
  });
});

describe("F-56 v2: the model transcode plumbing (Draco / KTX2)", () => {
  it("runs an external tool and stores the result hash-addressed", async () => {
    const dir = tmpProject();
    const srcAbs = path.join(dir, "incoming.glb");
    fs.writeFileSync(srcAbs, Buffer.from(makeGlb()));
    const stored = importAsset(dir, "gst.glb", new Uint8Array(fs.readFileSync(srcAbs)), {
      subdir: "models",
    });
    // The fake tool: a node script acting like gltf-transform optimize - it
    // copies the input to the output path it is given.
    const tool = path.join(dir, "tool.js");
    fs.writeFileSync(
      tool,
      'const fs = require("fs"); fs.copyFileSync(process.argv[2 + 1], process.argv[3 + 1]);'
    );
    const engineKind = "model.optimize";
    const result = await processMediaToAsset({
      projectDir: dir,
      sourcePath: stored.path,
      kind: engineKind,
      params: { toolCommand: process.execPath, toolArgs: [tool], textureCompress: "ktx2" },
      fileName: "cloudy-optimized.glb",
      subdir: "models",
    });
    expect(result.created).toBe(true);
    expect(result.format).toBe("glb");
    expect(result.path).toMatch(/^assets\/models\/cloudy-optimized.*\.glb$/);
  });

  it("reports a missing tool as a configuration problem (exit 2)", async () => {
    const dir = tmpProject();
    const srcAbs = path.join(dir, "in.glb");
    fs.writeFileSync(srcAbs, Buffer.from(makeGlb()));
    importAsset(dir, "missing.glb", new Uint8Array(fs.readFileSync(srcAbs)), { subdir: "models" });
    const result = await mediaModelOptimizeProject(dir, {
      source: "assets/models/missing.glb",
    });
    expect(result.exitCode).toBe(2);
    expect(result.configError).toContain("gltf-transform");
  });
});

describe("F-51: background removal is a model adapter (MED-03)", () => {
  const PNG_BYTES = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4, 5, 6, 7, 8,
  ]);

  function projectWithPng(): string {
    const dir = tmpProject();
    fs.mkdirSync(path.join(dir, "assets", "images"), { recursive: true });
    fs.writeFileSync(path.join(dir, "assets", "images", "hero.png"), PNG_BYTES);
    return dir;
  }

  it("refuses to run without a registered adapter", async () => {
    const dir = projectWithPng();
    const result = await mediaCutoutProject(dir, { source: "assets/images/hero.png" });
    expect(result.exitCode).toBe(2);
    expect(result.configError).toContain("No background-removal adapter");
  });

  it("stores the cutout and keeps the original restorable", async () => {
    const dir = projectWithPng();
    importAsset(
      dir,
      "hero.png",
      new Uint8Array(fs.readFileSync(path.join(dir, "assets", "images", "hero.png"))),
      {
        subdir: "images",
      }
    );
    registerBackgroundRemovalAdapter({
      id: "test-fake",
      removeBackground: async (input) => ({
        // A real adapter returns RGBA bytes; the fake flips bytes to prove it ran.
        bytes: input.slice().reverse(),
        model: "test-fake-v1",
      }),
    });
    const { removeBackgroundToAsset } = await import("@nova/web-engine");
    const before = createHash("sha256").update(fs.readFileSync(path.join(dir, "assets", "images", "hero.png"))).digest("hex");
    const result = await removeBackgroundToAsset({
      projectDir: dir,
      sourcePath: "assets/images/hero.png",
      adapterId: "test-fake",
    });
    expect(result.model).toBe("test-fake-v1");
    expect(result.originalPath).toBe("assets/images/hero.png");
    expect(result.path).toMatch(/^assets\/cutouts\/hero-cutout.*\.png$/);
    // The original is byte for byte the same - restoration is a no-op.
    const after = createHash("sha256").update(fs.readFileSync(path.join(dir, "assets", "images", "hero.png"))).digest("hex");
    expect(after).toBe(before);

    const cli = await mediaCutoutProject(dir, { source: "assets/images/hero.png", adapter: "test-fake" });
    expect(cli.exitCode).toBe(0);
    expect(cli.output).toContain("Nova cutout");
    expect(listBackgroundRemovalAdapters()).toContain("test-fake");
  });

  it("refuses an unknown adapter id loudly, not silently", async () => {
    const dir = projectWithPng();
    const result = await mediaCutoutProject(dir, { source: "assets/images/hero.png", adapter: "does-not-exist" });
    expect(result.exitCode).toBe(2);
    expect(result.configError).toContain("does-not-exist");
  });
});

// F-56 v3: the real-tool verification. These run the actual gltf-transform
// binary when it is installed (globally or on PATH); they are skipped
// otherwise so the suite stays environment-independent.
import { spawnSync } from "node:child_process";

function realToolVersion(): string | null {
  const probe = spawnSync("gltf-transform", ["--version"], { encoding: "utf8", timeout: 30000 });
  if (probe.status !== 0 && probe.error) return null;
  const line = `${probe.stdout ?? ""}${probe.stderr ?? ""}`.trim().split(/\r?\n/)[0] ?? "";
  return /^\d/.test(line) ? line : null;
}

const realTool = realToolVersion();
const describeRealTool = realTool ? describe : describe.skip;

/** A minimal but real GLB: a valid JSON chunk and correct GLB framing. */
function makeRealGlb(): Buffer {
  const json = Buffer.from(JSON.stringify({ asset: { version: "2.0", generator: "nova-f56" } }), "utf8");
  const padded = Buffer.alloc(Math.ceil(json.length / 4) * 4, 0x20);
  json.copy(padded);
  const chunkHeader = Buffer.alloc(8);
  chunkHeader.writeUInt32LE(padded.length, 0);
  chunkHeader.writeUInt32LE(0x4e4f534a, 4); // "JSON"
  const totalLength = 12 + 8 + padded.length;
  const header = Buffer.alloc(12);
  header.write("glTF", 0, "ascii");
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(totalLength, 8);
  return Buffer.concat([header, chunkHeader, padded]);
}

describeRealTool("F-56 v3: the real gltf-transform end-to-end (" + realTool + ")", () => {
  it("transcodes a real GLB through the project command with the tool from PATH", async () => {
    const dir = tmpProject();
    fs.mkdirSync(path.join(dir, "assets", "models"), { recursive: true });
    fs.writeFileSync(path.join(dir, "assets", "models", "hero.glb"), makeRealGlb());
    const result = await mediaModelOptimizeProject(dir, { source: "assets/models/hero.glb" });
    expect(result.exitCode).toBe(0);
    expect(result.configError).toBeUndefined();
    const stored = /Stored in: (.+)/.exec(result.output)?.[1]?.trim();
    expect(stored).toBeTruthy();
    const storedPath = path.join(dir, String(stored));
    expect(fs.existsSync(storedPath)).toBe(true);
    const storedBytes = fs.readFileSync(storedPath);
    // The tool output is still a GLB.
    expect(storedBytes.subarray(0, 4).toString("ascii")).toBe("glTF");
    expect(storedBytes.length).toBeGreaterThan(0);
  }, 120000);

  it("reports the detected tool version in the human output", async () => {
    const dir = tmpProject();
    fs.mkdirSync(path.join(dir, "assets", "models"), { recursive: true });
    fs.writeFileSync(path.join(dir, "assets", "models", "hero.glb"), makeRealGlb());
    const result = await mediaModelOptimizeProject(dir, { source: "assets/models/hero.glb" });
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain(`Tool: gltf-transform ${realTool!.split(/\s+/)[0]}`);
  }, 120000);

  it("reads a missing tool as a config error with an install hint", async () => {
    // Force the probe path with a command that cannot exist even on PATH.
    // This mirrors the environment without gltf-transform: the CLI must
    // answer exit 2 and name the install command.
    const dir = tmpProject();
    fs.mkdirSync(path.join(dir, "assets", "models"), { recursive: true });
    fs.writeFileSync(path.join(dir, "assets", "models", "hero.glb"), makeRealGlb());
    const previousPath = process.env.PATH;
    process.env.PATH = "";
    try {
      const result = await mediaModelOptimizeProject(dir, { source: "assets/models/hero.glb" });
      expect(result.exitCode).toBe(2);
      expect(result.configError).toContain("@gltf-transform/cli");
    } finally {
      process.env.PATH = previousPath;
    }
  }, 60000);
});

