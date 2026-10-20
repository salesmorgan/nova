import { describe, it, expect } from "vitest";
import {
  ComponentDefinitionError,
  ProjectGraph,
  NOVA_COMPONENT_API_VERSION,
  createComponentRegistry,
  defineComponent,
  validateComponentSpec,
  validateInstantiation,
} from "@nova/project-model";
import type { ComponentSpec, ElementNode } from "@nova/project-model";
import { WebCompiler } from "@nova/web-engine";

function badgeSpec(overrides: Partial<ComponentSpec> = {}): ComponentSpec {
  return {
    name: "SdkBadge",
    template: {
      tag: "view",
      attributes: { class: "badge" },
      children: [{ tag: "text", attributes: { content: "{label}" } }],
    },
    ...overrides,
  };
}

describe("Component SDK: defineComponent", () => {
  it("defines a valid component and reports no diagnostics", () => {
    const def = defineComponent(badgeSpec());
    expect(def.name).toBe("SdkBadge");
    expect(def.apiVersion).toBe(NOVA_COMPONENT_API_VERSION);
    expect(def.tag).toBe("div");
    expect(def.validate()).toEqual([]);
  });

  it("throws ComponentDefinitionError on a blocking spec error", () => {
    expect(() => defineComponent(badgeSpec({ name: "lowercase" }))).toThrow(ComponentDefinitionError);
    try {
      defineComponent(badgeSpec({ name: "1Badge" }));
      throw new Error("expected throw");
    } catch (error) {
      expect(error).toBeInstanceOf(ComponentDefinitionError);
      expect((error as ComponentDefinitionError).diagnostics[0].code).toBe("NOVA-PROJ-3004");
    }
  });

  it("validates a spec without throwing", () => {
    const diagnostics = validateComponentSpec({ name: "SdkBadge" });
    expect(diagnostics.some((d) => d.message.includes("template") || d.message.includes("render"))).toBe(true);
    expect(validateComponentSpec(badgeSpec())).toEqual([]);
  });

  it("reports a non-blocking warning for a mismatched API version", () => {
    const diagnostics = validateComponentSpec(badgeSpec({ apiVersion: 99 }));
    const mismatch = diagnostics.find((d) => d.code === "NOVA-EXT-8003");
    expect(mismatch?.severity).toBe("warning");
    expect(diagnostics.some((d) => d.severity === "error")).toBe(false);
    expect(() => defineComponent(badgeSpec({ apiVersion: 99 }))).not.toThrow();
  });

  it("rejects declaring both template and render", () => {
    const diagnostics = validateComponentSpec(
      badgeSpec({ render: () => ({ tag: "view" }) })
    );
    expect(diagnostics.some((d) => d.code === "NOVA-PROJ-3004")).toBe(true);
  });

  it("rejects unsafe prop identifiers", () => {
    // JSON.parse creates a real own "__proto__" key (an object literal would set the prototype instead).
    const spec = JSON.parse(
      '{"name":"SdkBadge","template":{"tag":"view"},"props":{"__proto__":{"type":"string"}}}'
    );
    const diagnostics = validateComponentSpec(spec);
    expect(diagnostics.some((d) => d.message.includes("__proto__"))).toBe(true);
  });
});

describe("Component SDK: materialization", () => {
  it("lowers a template to deterministic ElementNodes", () => {
    const def = defineComponent(badgeSpec());
    const first = def.toElementNode();
    const second = def.toElementNode();
    expect(first.tag).toBe("view");
    expect(first.id).toBe("nv-sdk:SdkBadge:root");
    expect(first.children[0]).toMatchObject({
      id: "nv-sdk:SdkBadge:root.0",
      tag: "text",
      attributes: { content: "{label}" },
    });
    expect(first).toEqual(second);
    expect(first).not.toBe(second);
  });

  it("applies definition styles to the root without overriding template styles", () => {
    const def = defineComponent(
      badgeSpec({
        styles: { color: "red", padding: "4px" },
        template: { tag: "view", styles: { color: "blue" }, children: [] },
      })
    );
    const root = def.toElementNode();
    expect(root.styles.color).toBe("blue");
    expect(root.styles.padding).toBe("4px");
  });

  it("wraps list and text templates in the declared tag", () => {
    const listDef = defineComponent({
      name: "SdkList",
      tag: "section",
      template: [{ tag: "text", attributes: { content: "a" } }, { tag: "text", attributes: { content: "b" } }],
    });
    const wrapped = listDef.toElementNode();
    expect(wrapped.tag).toBe("section");
    expect(wrapped.children).toHaveLength(2);

    const textDef = defineComponent({ name: "SdkText", tag: "p", template: "hello" });
    expect(textDef.toElementNode()).toMatchObject({ tag: "p", children: ["hello"] });
  });

  it("accepts hyphenated attribute and CSS keys (including custom properties)", () => {
    const def = defineComponent({
      name: "SdkStyled",
      styles: { "background-color": "red", "--brand-color": "green" },
      template: {
        tag: "view",
        attributes: { "aria-label": "hi", "data-x": 1 },
        styles: { "font-size": "12px" },
        children: [],
      },
    });
    expect(def.validate()).toEqual([]);
    const root = def.toElementNode();
    expect(root.attributes["aria-label"]).toBe("hi");
    expect(root.attributes["data-x"]).toBe(1);
    expect(root.styles["font-size"]).toBe("12px");
    expect(root.styles["background-color"]).toBe("red");
    expect(root.styles["--brand-color"]).toBe("green");
  });

  it("supports a render function and validates its output", () => {
    const def = defineComponent({
      name: "SdkCounter",
      state: { count: 3 },
      render: (ctx) => ({ tag: "text", attributes: { content: `count=${ctx.state.count}` } }),
    });
    expect(def.toElementNode().attributes.content).toBe("count=3");

    const throwing = defineComponent({
      name: "SdkThrow",
      render: () => {
        throw new Error("boom");
      },
    });
    expect(() => throwing.toElementNode()).toThrow(ComponentDefinitionError);

    const invalid = defineComponent({
      name: "SdkBad",
      render: () => ({ tag: "Not A Tag!" }),
    });
    expect(() => invalid.toElementNode()).toThrow(ComponentDefinitionError);
  });
});

describe("Component SDK: registry", () => {
  it("registers, resolves, lists and unregisters components", () => {
    const registry = createComponentRegistry();
    expect(registry.register(badgeSpec()).success).toBe(true);
    expect(registry.has("SdkBadge")).toBe(true);
    expect(registry.list()).toEqual(["SdkBadge"]);
    expect(registry.get("SdkBadge")?.name).toBe("SdkBadge");

    const resolve = registry.createResolver();
    expect(resolve("SdkBadge")).toMatchObject({ root: { tag: "view" } });
    expect(resolve("Missing")).toBeUndefined();

    expect(registry.unregister("SdkBadge")).toBe(true);
    expect(registry.has("SdkBadge")).toBe(false);
    registry.register(badgeSpec());
    registry.clear();
    expect(registry.list()).toEqual([]);
  });

  it("rejects duplicate registration with a diagnostic", () => {
    const registry = createComponentRegistry();
    expect(registry.register(badgeSpec()).success).toBe(true);
    const duplicate = registry.register(badgeSpec());
    expect(duplicate.success).toBe(false);
    expect(duplicate.diagnostics[0].code).toBe("NOVA-EXT-8001");
    expect(registry.list()).toEqual(["SdkBadge"]);
  });

  it("registers definitions into a ProjectGraph", () => {
    const registry = createComponentRegistry();
    registry.register(badgeSpec());
    const graph = new ProjectGraph();
    const diagnostics = registry.registerInto(graph);
    expect(diagnostics).toEqual([]);
    expect(graph.getComponentNames()).toContain("SdkBadge");
    expect(graph.getComponent("SdkBadge")?.uri).toBe("nova:sdk/SdkBadge");
  });
});

describe("Component SDK: instantiation validation", () => {
  it("flags missing required props as errors and type mismatches as warnings", () => {
    const def = defineComponent(
      badgeSpec({ props: { label: { type: "string", required: true }, count: { type: "number" } } })
    );
    const missing = validateInstantiation(def, {});
    expect(missing.valid).toBe(false);
    expect(missing.diagnostics[0].message).toContain("label");

    const mismatch = validateInstantiation(def, { label: "ok", count: "five" });
    expect(mismatch.valid).toBe(true);
    expect(mismatch.diagnostics[0].severity).toBe("warning");

    expect(validateInstantiation(def, { label: "ok", count: 5 }).diagnostics).toEqual([]);
  });

  it("treats a prop with a default as satisfied even when required", () => {
    const def = defineComponent(
      badgeSpec({ props: { label: { type: "string", required: true, default: "hi" } } })
    );
    expect(validateInstantiation(def, {}).diagnostics).toEqual([]);
    expect(def.resolve().props).toEqual({ label: "hi" });
  });

  it("warns (non-blocking) when a default does not match the declared type", () => {
    const diagnostics = validateComponentSpec(
      badgeSpec({ props: { count: { type: "number", default: "zero" } } })
    );
    const mismatch = diagnostics.find((d) => d.message.includes("default is string"));
    expect(mismatch?.severity).toBe("warning");
    expect(diagnostics.some((d) => d.severity === "error")).toBe(false);
  });
});

describe("Component SDK: prop defaults and slots", () => {
  it("applies a prop default when the instantiation omits the prop", () => {
    const registry = createComponentRegistry();
    registry.register({
      name: "SdkChip",
      props: { size: { type: "string", default: "md" } },
      template: {
        tag: "view",
        attributes: { class: "chip" },
        children: [{ tag: "text", attributes: { content: "size={size}" } }],
      },
    });
    const resolver = registry.createResolver();
    const compiler = new WebCompiler();
    const instantiate = (attributes: Record<string, string | number | boolean>) => ({
      id: "app",
      tag: "view",
      attributes: {},
      styles: {},
      children: [{ id: "c", tag: "SdkChip", attributes, styles: {}, children: [] }],
    });

    expect(compiler.compileToHtml(instantiate({}), { componentResolver: resolver })).toContain("size=md");
    expect(compiler.compileToHtml(instantiate({ size: "lg" }), { componentResolver: resolver })).toContain(
      "size=lg"
    );
  });

  it("fills a default slot outlet from the instantiation's children", () => {
    const registry = createComponentRegistry();
    registry.register({
      name: "SdkCard",
      template: {
        tag: "view",
        attributes: { class: "card" },
        children: [{ tag: "view", attributes: { "data-nova-slot": "default" } }],
      },
    });
    const resolver = registry.createResolver();
    const compiler = new WebCompiler();
    const instantiate = (children: ElementNode["children"]) => ({
      id: "app",
      tag: "view",
      attributes: {},
      styles: {},
      children: [{ id: "c", tag: "SdkCard", attributes: {}, styles: {}, children }],
    });

    const filled = compiler.compileToHtml(
      instantiate([{ id: "k", tag: "text", attributes: { content: "Slotted" }, styles: {}, children: [] }]),
      { componentResolver: resolver }
    );
    expect(filled).toContain("Slotted");
    expect(filled).not.toContain("data-nova-slot");

    const empty = compiler.compileToHtml(instantiate([]), { componentResolver: resolver });
    expect(empty).toContain("card");
    expect(empty).not.toContain("data-nova-slot");
  });

  it("fills slots for a plain ElementNode resolver too (engine-generic)", () => {
    const root: ElementNode = {
      id: "stack:root",
      tag: "view",
      attributes: { class: "stack" },
      styles: {},
      children: [{ id: "stack:slot", tag: "view", attributes: { "data-nova-slot": "default" }, styles: {}, children: [] }],
    };
    const app: ElementNode = {
      id: "app",
      tag: "view",
      attributes: {},
      styles: {},
      children: [
        {
          id: "s",
          tag: "SdkStack",
          attributes: {},
          styles: {},
          children: [{ id: "t", tag: "text", attributes: { content: "inner" }, styles: {}, children: [] }],
        },
      ],
    };
    const html = new WebCompiler().compileToHtml(app, { componentResolver: (name) => (name === "SdkStack" ? root : undefined) });
    expect(html).toContain("inner");
    expect(html).not.toContain("data-nova-slot");
  });

  it("resolve() forwards children into the default slot and lowers a fresh tree", () => {
    const def = defineComponent({
      name: "SdkOutlet",
      template: { tag: "view", attributes: { "data-nova-slot": "default" } },
    });
    const child: ElementNode = { id: "x", tag: "text", attributes: { content: "hi" }, styles: {}, children: [] };
    const resolution = def.resolve({ children: [child] });
    expect(resolution.slots?.default).toEqual([child]);
    expect(resolution.root).not.toBe(def.toElementNode());
  });
});

describe("Component SDK: end-to-end with WebCompiler", () => {
  it("expands a registered SDK component like a native component", () => {
    const registry = createComponentRegistry();
    registry.register(
      badgeSpec({
        props: { label: { type: "string", required: true } },
        styles: { color: "green" },
      })
    );
    const graph = new ProjectGraph();
    registry.registerInto(graph);

    const app: ElementNode = {
      id: "app-1",
      tag: "view",
      attributes: {},
      styles: {},
      children: [{ id: "badge-inst", tag: "SdkBadge", attributes: { label: "Hello SDK" }, styles: {}, children: [] }],
    };

    const compiler = new WebCompiler();
    const html = compiler.compileToHtml(app, {
      title: "SDK App",
      componentResolver: (name) => graph.getComponent(name)?.root,
    });

    expect(html).toContain("badge");
    expect(html).toContain("Hello SDK");
    expect(html).toContain("green");
  });
});
