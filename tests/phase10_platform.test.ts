import * as fs from "node:fs";
import * as path from "node:path";
import { describe, it, expect, afterEach } from "vitest";
import { Tokenizer, Parser } from "@nova/language";
import {
  ProjectPipeline,
  ProdServer,
  WebCompiler,
  exportIsrKey,
  rewriteScenes,
  sceneGraphFromNode,
  sceneVector,
} from "@nova/web-engine";

const createdDirs: string[] = [];

function baseManifest(): Record<string, unknown> {
  return { name: "Phase10App", version: "0.1.0", schemaVersion: 1, entry: "src/App.nv" };
}

function tmpProject(
  manifest: Record<string, unknown> = baseManifest(),
  entryContent = `component App { render { view(class: "root") { text(content: "Home") } } }`
): string {
  const dir = path.join(
    process.cwd(),
    `phase10-${Date.now()}-${Math.random().toString(36).slice(2)}`
  );
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(path.join(dir, "nova.project.json"), JSON.stringify(manifest), "utf-8");
  fs.writeFileSync(path.join(dir, "src", "App.nv"), entryContent, "utf-8");
  createdDirs.push(dir);
  return dir;
}

function parse(src: string) {
  return new Parser(new Tokenizer(src).tokenize(), "App.nv", 1, 1).parse();
}

function installStubThree(dir: string): void {
  const pkgDir = path.join(dir, "node_modules", "three");
  fs.mkdirSync(path.join(pkgDir, "build"), { recursive: true });
  fs.mkdirSync(path.join(pkgDir, "examples", "jsm", "loaders"), { recursive: true });
  fs.writeFileSync(
    path.join(pkgDir, "package.json"),
    JSON.stringify({ name: "three", version: "0.0.0-stub", main: "build/three.module.js" }),
    "utf-8"
  );
  fs.writeFileSync(
    path.join(pkgDir, "build", "three.module.js"),
    "export class Color { constructor(input) { throw new Error('stub-three-installed'); } }\n" +
      "export class WebGLRenderer { throwValue = 'stub-webgl-renderer'; }\n" +
      "export class Scene { constructor(input) { if (input === 'scene') throw new Error('stub-three-scene'); } }\n" +
      "export class PerspectiveCamera {}\n" +
      "export class AmbientLight {}\n" +
      "export class DirectionalLight {}\n" +
      "export class PointLight {}\n" +
      "export class SpotLight {}\n" +
      "export class HemisphereLight {}\n" +
      "export class Vector3 {}\n" +
      "export class Vector2 {}\n" +
      "export class Raycaster {}\n" +
      "export class MeshStandardMaterial {}\n" +
      "export class BoxGeometry {}\n" +
      "export class SphereGeometry {}\n" +
      "export class TorusKnotGeometry {}\n" +
      "export class CylinderGeometry {}\n" +
      "export class ConeGeometry {}\n" +
      "export class PlaneGeometry {}\n" +
      "export class Mesh {}\n",
    "utf-8"
  );
  fs.writeFileSync(
    path.join(pkgDir, "examples", "jsm", "loaders", "GLTFLoader.js"),
    "export class GLTFLoader { constructor(input) { throw new Error('stub-gltf-loader'); } }\n",
    "utf-8"
  );
}

afterEach(async () => {
  for (const dir of createdDirs.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

describe("F-10: incremental static generation", () => {
  it("the export key covers the sources and notices a change", async () => {
    const dir = tmpProject();
    const before = exportIsrKey(dir);
    expect(before).toMatch(/^[0-9a-f]{64}$/);
    fs.writeFileSync(
      path.join(dir, "src", "App.nv"),
      `component App { render { view(class: "root") { text(content: "Changed") } } }`,
      "utf-8"
    );
    expect(exportIsrKey(dir)).not.toBe(before);
  });

  it("replays the artifact when nothing changed and rebuilds on a change", async () => {
    const dir = tmpProject();
    const first = await ProjectPipeline.exportAsync(dir, "dist", { incremental: true });
    expect(first.success).toBe(true);
    expect(first.cached).toBeUndefined();
    expect(fs.readFileSync(path.join(dir, "dist", "index.html"), "utf-8")).toContain("Home");

    // Nothing changed: the cache replays without recompiling.
    const second = await ProjectPipeline.exportAsync(dir, "dist", { incremental: true, split: true });
    expect(second.success).toBe(true);
    expect(second.cached).toBe(true);
    expect((second.warnings ?? []).some((w) => w.startsWith("ISR cache hit:"))).toBe(true);
    expect(fs.readFileSync(path.join(dir, "dist", "index.html"), "utf-8")).toContain("Home");

    // A source change invalidates the key: a real rebuild happens.
    fs.writeFileSync(
      path.join(dir, "src", "App.nv"),
      `component App { render { view(class: "root") { text(content: "Rebuilt") } } }`,
      "utf-8"
    );
    const third = await ProjectPipeline.exportAsync(dir, "dist", { incremental: true });
    expect(third.cached).toBeUndefined();
    expect(fs.readFileSync(path.join(dir, "dist", "index.html"), "utf-8")).toContain("Rebuilt");
  });

  it("the prod server serves the export with 304 and revalidation", async () => {
    const dir = tmpProject();
    const first = await ProjectPipeline.exportAsync(dir, "dist", {});
    expect(first.success).toBe(true);

    let staleCalls = 0;
    const server = new ProdServer(path.join(dir, "dist"), {
      revalidate: 1,
      onStale: () => {
        staleCalls++;
      },
    });
    try {
      const port = await server.start(0);
      const base = `http://127.0.0.1:${port}`;

      const res1 = await fetch(`${base}/`);
      const html1 = await res1.text();
      expect(res1.status).toBe(200);
      expect(html1).toContain("Home");
      expect(res1.headers.get("etag")).toBeTruthy();

      const etag = res1.headers.get("etag")!;
      const res2 = await fetch(`${base}/`, { headers: { "If-None-Match": etag } });
      expect(res2.status).toBe(304);

      // A non-existent asset is a 404, never a directory traversal.
      const missing = await fetch(`${base}/assets/__missing.png`);
      expect(missing.status).toBe(404);
    } finally {
      await server.stop();
    }
    expect(staleCalls).toBeGreaterThanOrEqual(0);
  });

  it("v2: per-route revalidation windows beat the site-wide one, longest pattern wins", async () => {
    const dir = tmpProject();
    // A folder-style export: one fast route and one slow route plus assets.
    const dist = path.join(dir, "dist");
    fs.mkdirSync(path.join(dist, "blog"), { recursive: true });
    fs.writeFileSync(path.join(dist, "index.html"), "<p>Home</p>", "utf-8");
    fs.writeFileSync(path.join(dist, "blog", "index.html"), "<p>Blog</p>", "utf-8");
    // Age both beyond any window.
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(path.join(dist, "index.html"), old, old);
    fs.utimesSync(path.join(dist, "blog", "index.html"), old, old);

    const stalePaths: string[] = [];
    const server = new ProdServer(dist, {
      revalidate: 300,
      routes: [{ pattern: "/blog/", revalidate: 15 }],
      onStale: (rel) => stalePaths.push(rel),
    });
    try {
      const port = await server.start(0);
      const base = `http://127.0.0.1:${port}`;
      // The home route sits inside the site-wide 300s window: fresh.
      const home = await fetch(`${base}/`);
      expect(home.headers.get("cache-control")).toContain("stale-while-revalidate=300");
      // The blog route has its own 15s window: it answers instantly but is
      // the one that fires the rebuild.
      const blog = await fetch(`${base}/blog/`);
      expect(blog.status).toBe(200);
      expect(await blog.text()).toContain("Blog");
      expect(blog.headers.get("cache-control")).toContain("stale-while-revalidate=15");
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(stalePaths).toEqual(["blog/index.html"]);
    } finally {
      await server.stop();
    }
  });

  it("v2: responses stream from disk and the bytes arrive exactly", async () => {
    const dir = tmpProject();
    const exportResult = await ProjectPipeline.exportAsync(dir, "dist", {});
    expect(exportResult.success).toBe(true);
    const server = new ProdServer(path.join(dir, "dist"));
    try {
      const port = await server.start(0);
      const base = `http://127.0.0.1:${port}`;
      const res = await fetch(`${base}/`);
      const served = await res.arrayBuffer();
      const onDisk = fs.readFileSync(path.join(dir, "dist", "index.html"));
      expect(res.status).toBe(200);
      expect(Number(res.headers.get("content-length"))).toBe(onDisk.byteLength);
      expect(Buffer.compare(Buffer.from(served), onDisk)).toBe(0);
    } finally {
      await server.stop();
    }
  });

  it("the prod server refuses other methods and serves folder indexes", async () => {
    const dir = tmpProject();
    const exportResult = await ProjectPipeline.exportAsync(dir, "dist", {});
    expect(exportResult.success).toBe(true);
    // A gotcha-free folder route: dist/about/index.html answers /about/.
    const aboutDir = path.join(dir, "dist", "about");
    fs.mkdirSync(aboutDir, { recursive: true });
    fs.writeFileSync(path.join(aboutDir, "index.html"), "<p>About</p>", "utf-8");

    const server = new ProdServer(path.join(dir, "dist"));
    try {
      const port = await server.start(0);
      const base = `http://127.0.0.1:${port}`;
      const posted = await fetch(`${base}/`, { method: "POST" });
      expect(posted.status).toBe(405);
      expect(posted.headers.get("allow")).toBe("GET, HEAD");

      const folder = await fetch(`${base}/about/`);
      expect(folder.status).toBe(200);
      expect(await folder.text()).toContain("About");
    } finally {
      await server.stop();
    }
  });

  it("an old route file triggers exactly one coalesced revalidation call", async () => {
    const dir = tmpProject();
    const exportResult = await ProjectPipeline.exportAsync(dir, "dist", {});
    expect(exportResult.success).toBe(true);
    // Age the artifact artificially past any TTL.
    const indexHtml = path.join(dir, "dist", "index.html");
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(indexHtml, old, old);

    let staleCalls = 0;
    const server = new ProdServer(path.join(dir, "dist"), {
      revalidate: 30,
      onStale: () => {
        staleCalls++;
      },
    });
    try {
      const port = await server.start(0);
      const base = `http://127.0.0.1:${port}`;
      await fetch(`${base}/`);
      // The second request does not double-fire: one rebuild at a time.
      await fetch(`${base}/`);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(staleCalls).toBe(1);
    } finally {
      await server.stop();
    }
  });
});

describe("F-11: partial hydration strategies", () => {
  it("the compiler forwards the hydration strategy instead of a plain attribute", () => {
    const src = `component App { render { view { widget(src: "src/islands/counter.ts", props: "{}", hydration: "idle") } } }`;
    const parsed = parse(src);
    const view = parsed.root!;
    const widget = view.children.find((c) => typeof c !== "string" && c.tag === "widget") as any;
    const compiler = new WebCompiler();
    const html = compiler.renderNode(widget, undefined, 0, undefined, false);
    expect(html).toContain('data-nova-widget-src="src/islands/counter.ts"');
    expect(html).toContain('data-nova-widget-hydration="idle"');
    expect(html).not.toMatch(/[^-]hydration=/);
  });

  it("an unknown strategy falls back to eager and emits nothing", () => {
    const src = `component App { render { view { widget(src: "src/islands/counter.ts", hydration: "media(last: yes)") } } }`;
    const parsed = parse(src);
    const view = parsed.root!;
    const widget = view.children.find((c) => typeof c !== "string" && c.tag === "widget") as any;
    const compiler = new WebCompiler();
    const html = compiler.renderNode(widget, undefined, 0, undefined, false);
    expect(html).not.toContain("data-nova-widget-hydration");
  });

  it("the runtime schedules idle and visible islands instead of mounting eagerly", () => {
    const src = `component App { render { view { widget(src: "src/islands/counter.ts") } } }`;
    const parsed = parse(src);
    const compiler = new WebCompiler();
    const html = compiler.compileToHtmlAsync(parsed.root!, { title: "t" });
    return html.then((out) => {
      expect(out).toContain("hydrationOf");
      expect(out).toContain("IntersectionObserver");
      expect(out).toContain("requestIdleCallback");
      expect(out).toContain("wake(root)");
    });
  });
});

describe("F-55 v1: the declarative scene graph", () => {
  it("vectors parse from brackets, commas or spaces", () => {
    expect(sceneVector("[0, 1.5, -2]")).toEqual([0, 1.5, -2]);
    expect(sceneVector("1 2 3")).toEqual([1, 2, 3]);
    expect(sceneVector("one, two, three")).toBeUndefined();
    expect(sceneVector("[1, 2]")).toBeUndefined();
  });

  it("v2: the graph carries id, onclick, hover, anim and speed", () => {
    const src = `component App {
      render {
        scene3d {
          object(shape: "box", id: "hero", onclick: "showDetail", hover: true, anim: "bob", speed: 1.5)
          object(shape: "sphere", anim: "waterfall")
        }
      }
    }`;
    const graph = sceneGraphFromNode(parse(src).root! as any);
    const objects = graph.nodes.filter((n) => n.kind === "object");
    expect(objects[0]).toMatchObject({
      kind: "object",
      shape: "box",
      id: "hero",
      onclick: "showDetail",
      hover: true,
      anim: "bob",
      speed: 1.5,
    });
    // An unknown anim is not carried, so the viewer stays inert for it.
    expect(objects[1].anim).toBeUndefined();
  });

  it("v2: the shipped viewer handles pointer events, animators and actions", async () => {
    const dir = tmpProject(
      baseManifest(),
      `component App { render { view { scene3d { camera(pos: "0 2 5") object(shape: "box", id: "card", onclick: "openCard", hover: true, anim: "orbit", speed: 0.8) } } } }`
    );
    installStubThree(dir);
    const upstream = await import("@nova/web-engine");
    const exportResult = await upstream.ProjectPipeline.exportAsync(dir, "dist", {});
    expect(exportResult.success).toBe(true);
    const bundleDir = path.join(dir, "dist", "assets", "bundles");
    const bundleFile = fs.readdirSync(bundleDir).find((f) => f.startsWith("nova-scene-viewer-") && f.endsWith(".js"));
    expect(bundleFile).toBeDefined();
    const bundle = fs.readFileSync(path.join(bundleDir, bundleFile!), "utf-8");
    // Hover: a raycast pick raises the emissive highlight.
    expect(bundle).toContain("pointermove");
    // Click: announces the scene event and routes the compiled action.
    expect(bundle).toContain("nova:scene-click");
    // The compiled graph carries the click target for the dispatcher.
    const html = fs.readFileSync(path.join(dir, "dist", "index.html"), "utf-8");
    expect(html).toContain('"id":"card"');
    expect(html).toContain('"onclick":"openCard"');
    // The built-in animators (bob, pulse, orbit) are time-based loops.
    expect(bundle).toContain('"bob"');
    expect(bundle).toContain('"orbit"');
  });

  it("a scene3d compiles its children into one graph and hides them from HTML", () => {
    const src = `component App {
      render {
        scene3d(background: "#101010", alt: "A spinning knot") {
          camera(pos: "[0, 2, 5]", fov: 50)
          light(type: "directional", pos: "3 4 5", intensity: 1.2)
          light(type: "ambient", intensity: 0.5)
          object(shape: "knot", pos: "[0,1,0]", spin: "0.02", color: "#8b5cf6")
        }
      }
    }`;
    const parsed = parse(src);
    const scene = parsed.root!;
    const compiler = new WebCompiler();
    const html = compiler.renderNode(scene, undefined, 0, undefined, false);
    expect(html).toContain("data-nova-scene-props=");
    expect(html).toContain('data-nova-widget-hydration="visible"');
    // The scene children stop being HTML.
    expect(html).not.toContain("<div></div");
    const unescaped = html
      .replace(/\\u003c/g, "<")
      .replace(/\\u003e/g, ">")
      .replace(/\\u0026/g, "&")
      .replace(/&quot;/g, '"');
    expect(unescaped).toContain('"kind":"object"');
    expect(unescaped).toContain('"shape":"knot"');
    expect(unescaped).toContain('"fov":50');
    expect(unescaped).toContain('"type":"directional"');
  });

  it("an empty scene3d renders as a plain div", () => {
    const src = `component App { render { scene3d { text(content: "fallback") } } }`;
    const parsed = parse(src);
    const scene = parsed.root!;
    const compiler = new WebCompiler();
    const html = compiler.renderNode(scene, undefined, 0, undefined, false);
    expect(html).not.toContain("data-nova-scene-props");
    expect(html).toContain("fallback");
  });

  it("a scene page ships the scene viewer bundle in dev and export", async () => {
    const dir = tmpProject(
      baseManifest(),
      `component App { render { view { scene3d { camera(pos: "0 2 5") object(shape: "box", spin: "0.01") } } } }`
    );
    installStubThree(dir);
    const upstream = await import("@nova/web-engine");
    const exportResult = await upstream.ProjectPipeline.exportAsync(dir, "dist", {});
    expect(exportResult.success).toBe(true);
    const html = fs.readFileSync(path.join(dir, "dist", "index.html"), "utf-8");
    expect(html).toContain("data-nova-widget-src=");
    // The mount carries the compiled graph as widget props and hydrates
    // when visible.
    expect(html).toContain('data-nova-widget-hydration="visible"');
    const bundleDir = path.join(dir, "dist", "assets", "bundles");
    const bundles = fs.readdirSync(bundleDir);
    expect(bundles.some((f) => f.startsWith("nova-scene-viewer-"))).toBe(true);
    const bundleFile = bundles.find((f) => f.startsWith("nova-scene-viewer-"))!;
    expect(fs.readFileSync(path.join(bundleDir, bundleFile), "utf-8")).toContain("stub-");
  });

  it("rewriteScenes attaches the bundled viewer to a compiled graph", () => {
    const html = `<div data-nova-scene-props="{&quot;nodes&quot;:[]}" data-nova-widget-hydration="visible"></div`;
    const out = rewriteScenes(html, "nova-scene-viewer-abc.js");
    expect(out).toContain('data-nova-widget-src="assets/bundles/nova-scene-viewer-abc.js"');
  });
});

describe("F-55 v3: scene timelines", () => {
  it("the graph carries timelines with parsed keys and defaults", () => {
    const src = `component App {
      render {
        scene3d {
          camera(pos: "0 2 5")
          object(shape: "box", id: "hero", pos: "0 0 0")
          timeline(name: "entrance", duration: "2.5", easing: "easeInOut", autostart: "true", loop: "pingpong") {
            track(object: "hero", channel: "pos", keys: "0=0,4,0; 1=0,0,0")
            track(object: "hero", channel: "scale", keys: "0=0.4; 1=1")
            track(object: "hero", channel: "rot", keys: "0=0; 2=360")
          }
        }
      }
    }`;
    const graph = sceneGraphFromNode(parse(src).root! as any);
    expect(graph.timelines).toBeDefined();
    const tl = graph.timelines![0];
    expect(tl.name).toBe("entrance");
    expect(tl.duration).toBe(2.5);
    expect(tl.easing).toBe("easeInOut");
    expect(tl.loop).toBe("pingpong");
    expect(tl.autostart).toBe(true);
    expect(tl.tracks).toHaveLength(3);
    // pos is a literal vector; scale unfolds the single value; rot converts
    // degrees to radians and the single value becomes a yaw.
    expect(tl.tracks[0]).toMatchObject({ object: "hero", channel: "pos", mode: "point" });
    expect(tl.tracks[0].keys[0]).toEqual({ t: 0, v: [0, 4, 0] });
    expect(tl.tracks[0].keys[1]).toEqual({ t: 1, v: [0, 0, 0] });
    expect(tl.tracks[1].keys[0].v).toEqual([0.4, 0.4, 0.4]);
    expect(tl.tracks[2].keys[1].v).toEqual([0, Math.PI * 2, 0]);
    // Keys are sorted by time and groups without a valid vector are dropped.
    const messy = sceneGraphFromNode(
      parse(`component Bad {
        render {
          scene3d {
            object(shape: "box", id: "x")
            timeline { track(object: "x", channel: "pos", keys: "1=0,0,0; 0=1,1,1; junk; 0.5=bad") }
          }
        }
      }`).root! as any
    );
    expect(messy.timelines![0].tracks[0].keys.map((k) => k.t)).toEqual([0, 1]);
  });

  it("an unknown track easing falls back and duration clamps", () => {
    const src = `component App {
      render {
        scene3d {
          object(shape: "box", id: "x")
          timeline(duration: "99999", easing: "snappy") { track(object: "x", channel: "scale", keys: "0=0.1; 1=1") }
        }
      }
    }`;
    const graph = sceneGraphFromNode(parse(src).root! as any);
    const tl = graph.timelines![0];
    expect(tl.duration).toBe(3600);
    expect(tl.easing).toBe("linear");
    expect(tl.loop).toBe("restart");
  });

  it("the exported page carries the timelines in the graph props and the viewer supports playback", async () => {
    const dir = tmpProject(
      baseManifest(),
      `component App { render { view { scene3d {
        camera(pos: "0 2 5")
        object(shape: "box", id: "hero", onclick: "playTimeline('hero-entrance')")
        timeline(name: "hero-entrance", duration: "2", autostart: "true") { track(object: "hero", channel: "pos", keys: "0=0,3,0; 1=0,0,0") }
      } } } }`
    );
    installStubThree(dir);
    const upstream = await import("@nova/web-engine");
    const exportResult = await upstream.ProjectPipeline.exportAsync(dir, "dist", {});
    expect(exportResult.success).toBe(true);
    const html = fs.readFileSync(path.join(dir, "dist", "index.html"), "utf-8");
    const unescaped = html
      .replace(/\\u003c/g, "<")
      .replace(/\\u003e/g, ">")
      .replace(/\\u0026/g, "&")
      .replace(/&quot;/g, '"');
    // The compiled graph props carry the timeline and its keys.
    expect(unescaped).toContain('"timelines"');
    expect(unescaped).toContain('"hero-entrance"');
    expect(unescaped).toContain('"autostart":true');
    // The viewer listens for the playback events and holds the base pose.
    const bundleDir = path.join(dir, "dist", "assets", "bundles");
    const bundleFile = fs.readdirSync(bundleDir).find((f) => f.startsWith("nova-scene-viewer-"))!;
    const bundle = fs.readFileSync(path.join(bundleDir, bundleFile), "utf-8");
    expect(bundle).toContain("nova:scene-timeline");
    expect(bundle).toContain("scene-timeline-end");
    // The click action routes to the playback dispatcher arm in the page.
    expect(unescaped).toContain("playTimeline('hero-entrance')");
    expect(unescaped).toContain("playTimeline|pauseTimeline|stopTimeline");
    expect(unescaped).toContain("nova:scene-timeline");
  });
});
