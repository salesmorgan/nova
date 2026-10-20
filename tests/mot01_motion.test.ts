import * as fs from "node:fs";
import * as path from "node:path";
import { describe, it, expect, afterEach } from "vitest";
import {
  validateMotion,
  compileMotionToCss,
  compileMotionToWaapi,
  compileMotionRuntime,
  motionNeedsRuntime,
  parseAnimationNames,
  isExpensiveMotionProperty,
  keyframesName,
  MOTION_ATTR,
} from "@nova/motion";
import { WebCompiler, ProjectPipeline, DevServer, renderStudioHtml } from "@nova/web-engine";
import { DiagnosticCodes } from "@nova/diagnostics";
import type { MotionDocument } from "@nova/motion";
import type { ElementNode } from "@nova/project-model";

const activeServers: DevServer[] = [];
const createdDirs: string[] = [];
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

function tmpProject(): string {
  const dir = path.join(process.cwd(), `mot-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  createdDirs.push(dir);
  return dir;
}

function node(
  id: string,
  tag: string,
  attributes: Record<string, string | number | boolean> = {},
  children: Array<ElementNode | string> = []
): ElementNode {
  return { id, tag, attributes, styles: {}, children };
}

const FADE_IN: MotionDocument = {
  animations: [
    {
      name: "fadeIn",
      duration: "0.3s",
      easing: "ease",
      trigger: "load",
      keyframes: [
        { offset: 0, properties: { opacity: 0, transform: "translateY(8px)" } },
        { offset: 1, properties: { opacity: 1, transform: "translateY(0)" } },
      ],
    },
  ],
};

describe("GAP-MOT-01 motion model validation", () => {
  it("accepts a well-formed motion document", () => {
    const result = validateMotion(FADE_IN);
    expect(result.valid).toBe(true);
    expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    expect(result.motion?.animations).toHaveLength(1);
    expect(result.motion?.animations[0].name).toBe("fadeIn");
  });

  it("is tolerant of missing motion (empty document)", () => {
    const result = validateMotion(undefined);
    expect(result.valid).toBe(true);
    expect(result.motion?.animations).toEqual([]);
  });

  it("reports invalid names, durations and empty keyframes as errors", () => {
    const result = validateMotion({
      animations: [
        { name: "bad name!", duration: "0.3s", keyframes: [{ offset: 0, properties: { opacity: 0 } }] },
        { name: "noDuration", keyframes: [{ offset: 0, properties: { opacity: 0 } }] },
        { name: "emptyKf", duration: 300, keyframes: [] },
        { name: "badOffset", duration: 300, keyframes: [{ offset: 5, properties: { opacity: 0 } }] },
      ],
    });
    expect(result.valid).toBe(false);
    const codes = result.diagnostics.map((d) => d.code);
    expect(codes).toContain(DiagnosticCodes.MOT_INVALID_KEYFRAME);
  });

  it("warns on duplicate animation names and unknown triggers", () => {
    const result = validateMotion({
      animations: [
        { name: "dup", duration: 100, keyframes: [{ offset: 0, properties: { opacity: 0 } }] },
        { name: "dup", duration: 100, trigger: "teleport", keyframes: [{ offset: 0, properties: { opacity: 1 } }] },
      ],
    });
    const codes = result.diagnostics.map((d) => d.code);
    expect(codes).toContain(DiagnosticCodes.MOT_DUPLICATE_ANIMATION);
    expect(codes).toContain(DiagnosticCodes.MOT_INVALID_TRIGGER);
    // get normalized back to a supported trigger
    expect(result.motion?.animations[1].trigger).toBe("load");
  });

  it("warns (NOVA-PERF-9002) for layout-affecting properties (GAP-MOT-04)", () => {
    expect(isExpensiveMotionProperty("transform")).toBe(false);
    expect(isExpensiveMotionProperty("opacity")).toBe(false);
    expect(isExpensiveMotionProperty("width")).toBe(true);

    const result = validateMotion({
      animations: [
        { name: "grow", duration: 200, keyframes: [{ offset: 0, properties: { width: "0px" } }] },
      ],
    });
    expect(result.valid).toBe(true);
    const warn = result.diagnostics.find((d) => d.code === DiagnosticCodes.PERF_EXPENSIVE_ANIMATION);
    expect(warn).toBeDefined();
    expect(warn?.severity).toBe("warning");
  });
});

describe("GAP-MOT-01 CSS / WAAPI compilation", () => {
  it("emits @keyframes and a load-trigger activation rule", () => {
    const css = compileMotionToCss(FADE_IN);
    expect(css).toContain(`@keyframes ${keyframesName("fadeIn")}`);
    expect(css).toContain("0% {");
    expect(css).toContain("100% {");
    expect(css).toContain("opacity: 0");
    expect(css).toContain(`[${MOTION_ATTR}~="fadeIn"] { animation:`);
  });

  it("honours prefers-reduced-motion (GAP-MOT-04)", () => {
    const css = compileMotionToCss(FADE_IN);
    expect(css).toContain("@media (prefers-reduced-motion: reduce)");
    expect(css).toContain("animation: none !important");
  });

  it("uses pseudo-class activation for hover/focus triggers", () => {
    const doc: MotionDocument = {
      animations: [
        { name: "lift", duration: 150, trigger: "hover", keyframes: [{ offset: 0, properties: { transform: "none" } }] },
        { name: "ring", duration: 150, trigger: "focus", keyframes: [{ offset: 0, properties: { outline: "0" } }] },
      ],
    };
    const css = compileMotionToCss(doc);
    expect(css).toContain(`[${MOTION_ATTR}~="lift"]:hover`);
    expect(css).toContain(`[${MOTION_ATTR}~="ring"]:focus`);
    expect(motionNeedsRuntime(doc)).toBe(false);
  });

  it("compiles a WAAPI description with normalized offsets", () => {
    const config = compileMotionToWaapi({
      animations: [
        { name: "fade", duration: "0.5s", delay: 100, keyframes: [{ offset: "25%", properties: { opacity: 0.5 } }] },
      ],
    });
    expect(config.fade.options.duration).toBe(500);
    expect(config.fade.options.delay).toBe(100);
    expect(config.fade.keyframes[0].offset).toBeCloseTo(0.25);
  });

  it("only emits a runtime for JS-driven triggers", () => {
    const scrollDoc: MotionDocument = {
      animations: [
        {
          name: "reveal",
          duration: 400,
          trigger: "scroll",
          keyframes: [{ offset: 0, properties: { opacity: 0 } }],
        },
      ],
    };
    expect(motionNeedsRuntime(scrollDoc)).toBe(true);
    const runtime = compileMotionRuntime(scrollDoc);
    expect(runtime).toContain("IntersectionObserver");
    expect(runtime).toContain("nv-anim-play-");
    expect(runtime).toContain('"reveal"');
    expect(compileMotionRuntime(FADE_IN)).toBe("");
  });

  it("parses animation references and ignores timing keywords", () => {
    expect(parseAnimationNames("fadeIn 0.3s ease")).toEqual(["fadeIn"]);
    expect(parseAnimationNames("fadeIn, slideUp")).toEqual(["fadeIn", "slideUp"]);
    expect(parseAnimationNames(undefined)).toEqual([]);
  });
});

describe("GAP-MOT-01 rendering integration", () => {
  it("maps the animation attribute to data-nv-anim and injects CSS + runtime", () => {
    const root = node("view-0", "view", { class: "hero", animation: "fadeIn" });
    const html = new WebCompiler().compileToHtml(root, { motion: FADE_IN });
    expect(html).toContain(`${MOTION_ATTR}="fadeIn"`);
    expect(html).not.toContain('animation="fadeIn"');
    expect(html).toContain(`@keyframes ${keyframesName("fadeIn")}`);
    expect(html).toContain("prefers-reduced-motion");
  });

  it("drops unknown animation references when a motion document is present", () => {
    const root = node("view-0", "view", { animation: "fadeIn ghost" });
    const html = new WebCompiler().compileToHtml(root, { motion: FADE_IN });
    expect(html).toContain(`${MOTION_ATTR}="fadeIn"`);
    expect(html).not.toContain("ghost");
  });
});

describe("GAP-MOT-01 pipeline integration", () => {
  it("validates manifest motion, warns on unknown refs and renders motion", () => {
    const dir = tmpProject();
    fs.writeFileSync(
      path.join(dir, "nova.project.json"),
      JSON.stringify({
        name: "MotionApp",
        version: "1.0.0",
        schemaVersion: 1,
        entry: "src/index.nv",
        motion: {
          animations: [
            {
              name: "fadeIn",
              duration: "0.3s",
              keyframes: [
                { offset: 0, properties: { opacity: 0 } },
                { offset: 1, properties: { opacity: 1 } },
              ],
            },
          ],
        },
      }),
      "utf-8"
    );
    fs.writeFileSync(
      path.join(dir, "src", "index.nv"),
      `component App {
  render {
    view(class: "hero", animation: "fadeIn, ghost") {
      text(content: "Hello")
    }
  }
}
`,
      "utf-8"
    );

    const result = ProjectPipeline.runSync(dir);
    expect(result.success).toBe(true);
    expect(result.html).toContain(`${MOTION_ATTR}="fadeIn"`);
    expect(result.html).toContain(`@keyframes ${keyframesName("fadeIn")}`);
    expect(result.diagnostics.some((d) => d.code === DiagnosticCodes.MOT_UNKNOWN_ANIMATION)).toBe(true);
  });

  it("blocks the build on a malformed motion document", () => {
    const dir = tmpProject();
    fs.writeFileSync(
      path.join(dir, "nova.project.json"),
      JSON.stringify({
        name: "BadMotion",
        version: "1.0.0",
        schemaVersion: 1,
        entry: "src/index.nv",
        motion: { animations: [{ name: "bad!", duration: "0.3s", keyframes: [] }] },
      }),
      "utf-8"
    );
    fs.writeFileSync(
      path.join(dir, "src", "index.nv"),
      `component App { render { view(class: "x") { text(content: "hi") } } }\n`,
      "utf-8"
    );

    const result = ProjectPipeline.runSync(dir);
    expect(result.success).toBe(false);
    expect(result.diagnostics.some((d) => d.code === DiagnosticCodes.MOT_INVALID_KEYFRAME)).toBe(true);
  });
});

describe("GAP-MOT-02 Studio motion timeline", () => {
  it("exposes the motion timeline editor with a syntactically valid script", () => {
    const html = renderStudioHtml("MotionApp", "src/App.nv");
    expect(html).toContain('id="tab-btn-motion"');
    expect(html).toContain("loadMotion");
    expect(html).toContain("renderMotionInspector");
    expect(html).toContain("saveMotion");
    expect(html).toContain("applyMotionToSelection");
    expect(html).toContain("scrubMotion");
    expect(html).toContain("/__nova_api/motion");

    const re = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
    let m: RegExpExecArray | null;
    let count = 0;
    while ((m = re.exec(html)) !== null) {
      if (/\bsrc\s*=/.test(m[1] || "")) continue;
      count++;
      expect(() => new Function(m![2])).not.toThrow();
    }
    expect(count).toBeGreaterThan(0);
  });

  it("round-trips the motion document through the Studio API", async () => {
    const dir = tmpProject();
    fs.writeFileSync(
      path.join(dir, "nova.project.json"),
      JSON.stringify({ name: "MotionApi", version: "1.0.0", schemaVersion: 1, entry: "src/index.nv" }),
      "utf-8"
    );
    fs.writeFileSync(
      path.join(dir, "src", "index.nv"),
      `component App { render { view(class: "x") { text(content: "hi") } } }\n`,
      "utf-8"
    );

    const server = new DevServer();
    activeServers.push(server);
    const port = await server.start(dir, 0);
    const base = `http://127.0.0.1:${port}`;

    const empty = await (await fetch(`${base}/__nova_api/motion`)).json();
    expect(empty.success).toBe(true);
    expect(empty.motion.animations).toEqual([]);

    const doc = {
      animations: [
        {
          name: "fadeIn",
          duration: "0.3s",
          trigger: "load",
          keyframes: [
            { offset: 0, properties: { opacity: 0 } },
            { offset: 1, properties: { opacity: 1 } },
          ],
        },
      ],
    };
    const saved = await (
      await fetch(`${base}/__nova_api/motion`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ motion: doc }),
      })
    ).json();
    expect(saved.success).toBe(true);
    expect(saved.motion.animations[0].name).toBe("fadeIn");

    const reloaded = await (await fetch(`${base}/__nova_api/motion`)).json();
    expect(reloaded.motion.animations[0].name).toBe("fadeIn");

    const persisted = JSON.parse(fs.readFileSync(path.join(dir, "nova.project.json"), "utf-8"));
    expect(persisted.motion.animations[0].name).toBe("fadeIn");

    const rejected = await fetch(`${base}/__nova_api/motion`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ motion: { animations: [{ name: "bad!", duration: 1, keyframes: [] }] } }),
    });
    expect(rejected.status).toBe(400);
  });
});
