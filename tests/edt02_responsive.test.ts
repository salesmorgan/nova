import { describe, it, expect } from "vitest";
import {
  WebCompiler,
  renderStudioHtml,
  splitResponsiveStyleKey,
  RESPONSIVE_BREAKPOINTS,
} from "@nova/web-engine";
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

function render(
  root: ElementNode,
  opts: { cache?: BoundedLRUCache<string, string>; bridge?: boolean } = {}
): string {
  return new WebCompiler().compileToHtml(root, {
    fragmentCache: opts.cache,
    enableStudioBridge: opts.bridge,
  });
}

describe("GAP-EDT-02 responsive breakpoint styles", () => {
  it("recognises breakpoint style keys but not ordinary properties", () => {
    expect(splitResponsiveStyleKey("md_padding")).toEqual({ breakpoint: "md", property: "padding" });
    expect(splitResponsiveStyleKey("2xl_font-size")).toEqual({ breakpoint: "2xl", property: "font-size" });
    expect(splitResponsiveStyleKey("xs_display")).toEqual({ breakpoint: "xs", property: "display" });
    expect(splitResponsiveStyleKey("padding")).toBeNull();
    expect(splitResponsiveStyleKey("state_count")).toBeNull();
    expect(splitResponsiveStyleKey("_padding")).toBeNull();
    expect(splitResponsiveStyleKey("md_")).toBeNull();
    for (const bp of RESPONSIVE_BREAKPOINTS) {
      expect(splitResponsiveStyleKey(`${bp}_color`)?.breakpoint).toBe(bp);
    }
  });

  it("emits base + @media rules and drops the inline style for responsive nodes", () => {
    const root = node("view-0", "view", { class: "app" }, {
      padding: "24px",
      "md_padding": "12px",
      "sm_padding": "8px",
    }, [node("text-10", "text", { content: "Hi" })]);

    const html = render(root);

    // Selector hook present, inline style removed (styles live in the stylesheet).
    expect(html).toContain('data-nv-r="view-0"');
    expect(html).not.toContain('style="padding: 24px"');

    // Base rule emitted outside any media query.
    expect(html).toContain('[data-nv-r="view-0"] { padding: 24px }');
    // Breakpoint overrides emitted as mobile-first min-width media queries.
    expect(html).toContain("@media (min-width: 640px)");
    expect(html).toContain("@media (min-width: 768px)");
    expect(html).toContain('[data-nv-r="view-0"] { padding: 8px }');
    expect(html).toContain('[data-nv-r="view-0"] { padding: 12px }');

    // Base rule must precede media rules so cascade order is correct.
    expect(html.indexOf('[data-nv-r="view-0"] { padding: 24px }')).toBeLessThan(
      html.indexOf("@media (min-width: 640px)")
    );
    // Ascending breakpoint order.
    expect(html.indexOf("@media (min-width: 640px)")).toBeLessThan(
      html.indexOf("@media (min-width: 768px)")
    );
  });

  it("supports xs as a max-width rule and leaves non-responsive nodes inline", () => {
    const root = node("view-0", "view", {}, {
      padding: "16px",
      xs_padding: "4px",
    }, [node("view-1", "view", {}, { color: "red" }, [])]);

    const html = render(root);
    expect(html).toContain("@media (max-width: 639px)");
    expect(html).toContain('[data-nv-r="view-0"] { padding: 4px }');
    // The non-responsive child keeps its inline style.
    expect(html).toContain('style="color: red"');
  });

  it("keeps the async path identical and preserves responsive CSS across a cached re-render", async () => {
    const root = node("view-0", "view", { class: "app" }, {
      padding: "24px",
      lg_padding: "40px",
    }, [node("text-10", "text", { content: "Hi" })]);

    const cold = render(root);
    const asyncHtml = await new WebCompiler().compileToHtmlAsync(root, {});
    expect(asyncHtml).toBe(cold);

    const cache = new BoundedLRUCache<string, string>(512, 8 * 1024 * 1024);
    const first = render(root, { cache });
    const second = render(root, { cache });
    expect(second).toBe(first);
    // The cached re-render must still include the responsive rules (they are never cached).
    expect(second).toContain("@media (min-width: 1024px)");
    expect(second).toContain('[data-nv-r="view-0"] { padding: 40px }');
  });

  it("sanitises responsive property names and values", () => {
    const root = node("view-0", "view", {}, {
      "md_padding": "8px; } body { background: red",
      "md_evil<script": "1px",
    }, []);
    const html = render(root);
    // Value cannot break out of the declaration block (no braces/semicolons survive).
    expect(html).not.toContain("body { background");
    expect(html).not.toContain("8px; }");
    // Invalid property name is rejected entirely.
    expect(html).not.toContain("evil");
  });

  it("exposes breakpoint authoring + overflow detection in the Studio with a valid script", () => {
    const html = renderStudioHtml("Edt02App", "src/App.nv");
    expect(html).toContain("setEditBreakpoint");
    expect(html).toContain("activeEditBreakpoint");
    expect(html).toContain("detectPreviewOverflow");
    expect(html).toContain('id="overflow-badge"');
    expect(html).toContain("Base (all sizes)");
    expect(html).toContain("updateStyle");

    // Every inline script must still be syntactically valid.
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

  it("tags each responsive element with a unique selector", () => {
    const root = node("view-0", "view", {}, { sm_padding: "1px" }, [
      node("view-1", "view", {}, { md_margin: "2px" }, []),
    ]);
    const html = render(root);
    expect(html).toContain('[data-nv-r="view-0"] { padding: 1px }');
    expect(html).toContain('[data-nv-r="view-1"] { margin: 2px }');
  });
});
