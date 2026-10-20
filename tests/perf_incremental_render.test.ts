import { describe, it, expect } from "vitest";
import { WebCompiler, ProjectPipeline, type RenderCacheStats } from "@nova/web-engine";
import { BoundedLRUCache } from "@nova/core";
import type { ElementNode } from "@nova/project-model";

function node(
  id: string,
  tag: string,
  attributes: Record<string, string | number | boolean> = {},
  styles: Record<string, string | number> = {},
  children: Array<ElementNode | string> = []
): ElementNode {
  return { id, tag, attributes, styles, children };
}

function newCache() {
  return new BoundedLRUCache<string, string>(512, 8 * 1024 * 1024);
}

function render(
  root: ElementNode,
  opts: { cache?: BoundedLRUCache<string, string>; stats?: RenderCacheStats; bridge?: boolean; state?: Record<string, string | number | boolean> } = {}
): string {
  return new WebCompiler().compileToHtml(root, {
    fragmentCache: opts.cache,
    renderStats: opts.stats,
    enableStudioBridge: opts.bridge,
    state: opts.state,
  });
}

describe("GAP-PERF-01 incremental render (static fragment cache)", () => {
  it("produces byte-identical output to a cold render", () => {
    const root = node("view-0", "view", { class: "app" }, { padding: "4px" }, [
      node("text-10", "text", { content: "Hello" }),
      node("button-30", "button", { label: "Go" }, { color: "red" }),
      node("view-50", "view", {}, {}, [node("image-60", "image", { src: "/a.png" }, {}, [])]),
    ]);
    const cold = render(root);
    const cached = render(root, { cache: newCache() });
    expect(cached).toBe(cold);
  });

  it("produces byte-identical output with the studio bridge enabled", () => {
    const root = node("view-0", "view", {}, {}, [
      node("text-10", "text", { content: "Hi" }),
      node("text-20", "text", { content: "There" }),
    ]);
    expect(render(root, { cache: newCache(), bridge: true })).toBe(render(root, { bridge: true }));
  });

  it("reuses fragments on a repeat compile (hits, no misses)", () => {
    const root = node("view-0", "view", {}, {}, [
      node("text-10", "text", { content: "Hello" }),
      node("button-30", "button", { label: "Go" }),
    ]);
    const cache = newCache();
    const stats: RenderCacheStats = { hits: 0, misses: 0 };
    render(root, { cache, stats });
    const firstMisses = stats.misses;
    expect(firstMisses).toBeGreaterThan(0);
    stats.hits = 0;
    stats.misses = 0;
    render(root, { cache, stats });
    expect(stats.misses).toBe(0);
    expect(stats.hits).toBeGreaterThan(0);
  });

  it("only re-renders the changed subtree, reusing unchanged siblings", () => {
    const mk = (btnLabel: string) =>
      node("view-0", "view", {}, {}, [
        node("text-10", "text", { content: "Static header" }),
        node("view-20", "view", {}, {}, [node("text-30", "text", { content: "Static body" })]),
        node("button-40", "button", { label: btnLabel }),
      ]);
    const cache = newCache();
    const stats: RenderCacheStats = { hits: 0, misses: 0 };
    const first = render(mk("Save"), { cache, stats });
    stats.hits = 0;
    stats.misses = 0;
    const second = render(mk("Submit"), { cache, stats });
    expect(second).toBe(render(mk("Submit")));
    expect(second).not.toBe(first);
    expect(stats.hits).toBeGreaterThan(0);
  });

  it("never serves a stale fragment for state-interpolated subtrees", () => {
    const root = node("view-0", "view", {}, {}, [node("text-10", "text", { content: "Count: {count}" })]);
    const cache = newCache();
    const a = render(root, { cache, state: { count: 1 } });
    const b = render(root, { cache, state: { count: 2 } });
    expect(a).toContain("Count: 1");
    expect(b).toContain("Count: 2");
    expect(b).toBe(render(root, { state: { count: 2 } }));
  });

  it("re-renders when a static subtree's style changes", () => {
    const mk = (pad: string) => node("view-0", "view", {}, { padding: pad }, [node("text-10", "text", { content: "x" })]);
    const cache = newCache();
    const a = render(mk("1px"), { cache });
    const b = render(mk("9px"), { cache });
    expect(a).toContain("padding: 1px");
    expect(b).toContain("padding: 9px");
    expect(b).toBe(render(mk("9px")));
  });

  it("stays byte-identical across randomized trees (cache vs cold)", () => {
    const rand = (seed: number) => {
      let s = seed;
      return () => {
        s = (s * 1103515245 + 12345) & 0x7fffffff;
        return s / 0x7fffffff;
      };
    };
    const tags = ["view", "text", "button", "card", "list", "item"];
    for (let seed = 1; seed <= 30; seed++) {
      const r = rand(seed);
      let counter = 0;
      const build = (depth: number): ElementNode => {
        const tag = tags[Math.floor(r() * tags.length)];
        const id = `${tag}-${counter++}`;
        const attrs: Record<string, string | number | boolean> = {};
        if (tag === "text") attrs.content = `t${counter}`;
        if (tag === "button") attrs.label = `b${counter}`;
        const styles: Record<string, string | number> = {};
        if (r() > 0.5) styles.padding = `${Math.floor(r() * 10)}px`;
        const children: Array<ElementNode | string> = [];
        const count = depth <= 0 ? 0 : Math.floor(r() * 3);
        for (let i = 0; i < count; i++) {
          if (r() > 0.85) children.push(`text-${i}`);
          else children.push(build(depth - 1));
        }
        return node(id, tag, attrs, styles, children);
      };
      const root = build(4);
      ProjectPipeline.clearRenderCache();
      expect(render(root, { cache: newCache() })).toBe(render(root));
    }
  });
});
