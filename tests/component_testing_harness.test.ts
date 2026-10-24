import { describe, it, expect } from "vitest";
import { createComponentHarness, HarnessError } from "@nova/testing";
import { defineComponent } from "@nova/project-model";
import type { ElementNode } from "@nova/project-model";

function el(
  tag: string,
  attributes: ElementNode["attributes"] = {},
  children: ElementNode["children"] = []
): ElementNode {
  return { id: `test:${tag}`, tag, attributes, styles: {}, children };
}

const badgeSpec = {
  name: "TestBadge",
  tag: "span",
  props: { label: { type: "string", default: "Badge", }, tone: { type: "string", default: "neutral" } },
  template: {
    tag: "text",
    attributes: { content: "{tone} {label}" },
  },
};

const cardSpec = {
  name: "TestCard",
  template: {
    tag: "view",
    attributes: { class: "card" },
    children: [
      { tag: "heading", attributes: { label: "Title" } },
      { tag: "view", attributes: { "data-nova-slot": "default" } },
    ],
  },
};

const sidebarSpec = {
  name: "TestSidebar",
  template: {
    tag: "container",
    children: [
      { tag: "view", attributes: { "data-nova-slot": "default" } },
      { tag: "view", attributes: { "data-nova-slot": "footer" } },
    ],
  },
};

const panelSpec = {
  name: "TestPanel",
  props: { title: { type: "string", required: true } },
  template: {
    tag: "card",
    children: [
      { tag: "text", attributes: { content: "{title}" } },
      { tag: "TestBadge", attributes: { label: "inner" } },
    ],
  },
};

const riskySpec = {
  name: "TestRisky",
  props: { body: { type: "string" } },
  template: {
    tag: "view",
    children: [{ tag: "bogus-tag", attributes: { class: "x" } }],
  },
};

const deepSpec = (name: string, inner = "TestDeep0"): { name: string; template: unknown } => ({
  name,
  template: { tag: "view", children: [{ tag: inner }] },
});

function buildHarness(): ReturnType<typeof createComponentHarness> {
  return createComponentHarness([badgeSpec, cardSpec, sidebarSpec, panelSpec, riskySpec, deepSpec("TestDeep0"), deepSpec("TestDeep1", "TestDeep0")] as never[]);
}

describe("component testing harness", () => {
  it("renders a simple component to expected HTML", () => {
    const harness = buildHarness();
    const result = harness.render("TestBadge", { props: { label: "Hello", tone: "dark" } });
    expect(result.html).toBe("<p>dark Hello</p>");
    expect(result.dump()).toBe(result.html);
  });

  it("merges prop defaults and interpolates {var} into text and attributes", () => {
    const harness = buildHarness();
    const withDefaults = harness.render("TestBadge");
    expect(withDefaults.html).toBe("<p>neutral Badge</p>");

    const custom = harness.render("TestCard", { props: {} });
    // heading's label shorthand becomes text content
    expect(custom.html).toContain("<h2>Title</h2>");
    expect(custom.text).toBe("Title");

    // attribute interpolation
    const attrHarness = createComponentHarness([
      {
        name: "TestLinked",
        template: { tag: "link", attributes: { href: "/u/{name}" } },
      },
    ] as never[]);
    const linked = attrHarness.render("TestLinked", { props: { name: "ada" } }) as { html: string };
    expect(linked.html).toBe('<a href="/u/ada"></a>');
  });

  it("extracts text from children of the resolved tree", () => {
    const harness = buildHarness();
    const result = harness.render("TestCard", {
      slots: { default: el("text", { content: "Body content" }) },
    });
    expect(result.html).toContain("Body content");
    expect(result.text).toBe("Title Body content");
    expect(result.html).not.toContain("data-nova-slot");
  });

  it("fills the default slot when content is provided", () => {
    const harness = buildHarness();
    const result = harness.render("TestCard", {
      slots: { default: el("text", { content: "Slotted" }) },
    });
    expect(result.html).toContain("Slotted");
  });

  it("renders named slots into their outlets", () => {
    const harness = buildHarness();
    const result = harness.render("TestSidebar", {
      slots: {
        default: el("text", { content: "main" }),
        footer: [el("text", { content: "foot" })],
      },
    });
    expect(result.html).toContain("main");
    expect(result.html).toContain("foot");
  });

  it("renders nested component A wrapping component B", () => {
    const harness = buildHarness();
    const result = harness.render("TestPanel", { props: { title: "Panel title" } });
    expect(result.html).toContain("<p>Panel title</p>");
    expect(result.html).toContain("<p>neutral inner</p>");
  });

  it("falls back to <div data-nova-component> for unregistered catalog-miss tags", () => {
    const harness = buildHarness();
    const result = harness.render("TestRisky");
    expect(result.html).toContain('<div data-nova-component="bogus-tag" class="x"></div>');
  });

  it("throws HarnessError for an unregistered component name", () => {
    const harness = buildHarness();
    expect(() => harness.render("NoSuchThing")).toThrow(HarnessError);
    expect(() => harness.render("NoSuchThing")).toThrow(/not registered/i);
  });

  it("throws HarnessError when required props are missing", () => {
    const harness = buildHarness();
    expect(() => harness.render("TestPanel")).toThrow(HarnessError);
    expect(() => harness.render("TestPanel")).toThrow(/title/i);
  });

  it("throws HarnessError past the depth cap of 8", () => {
    // Self-referential component chain: TestRec renders itself.
    const selfRef = {
      name: "TestRec",
      template: { tag: "view", children: [{ tag: "TestRecDeep" }] },
    };
    const deep = deepSpec("TestRecDeep", "TestRec");
    const selfLoop = createComponentHarness([selfRef, deep] as never[]);
    expect(() => selfLoop.render("TestRec")).toThrow(HarnessError);
    expect(() => selfLoop.render("TestRec")).toThrow(/too deep/i);

    // A depth-8 chain still renders fine: 8 distinct nested components is OK.
    const names = Array.from({ length: 12 }, (_, i) => `TestChain${i}`);
    const chainHarness = createComponentHarness(
      names.map((n, i) => deepSpec(n, i === 0 ? "view" : names[i - 1]))
    );
    expect(() => chainHarness.render("TestChain11")).toThrow(HarnessError);
    expect(() => chainHarness.render("TestChain7")).not.toThrow();
  });

  it("escapes HTML to prevent injection from props or templates", () => {
    const harness = buildHarness();
    const result = harness.render("TestRisky", { props: {} });
    // bogus-tag renders literally; escaping applies to user-provided values
    const injected = createComponentHarness([
      {
        name: "TestEscape",
        props: { body: { type: "string" } },
        template: { tag: "text", attributes: { content: "{body}" } },
      },
    ] as never[]);
    const esc = injected.render("TestEscape", { props: { body: '<img onerror="x">' } }) as { html: string };
    expect(esc.html).toBe("<p>&lt;img onerror=&quot;x&quot;&gt;</p>");
  });

  it("counts element nodes with the count() helper", () => {
    const harness = buildHarness();
    const result = harness.render("TestCard");
    expect(result.count((node) => (node as ElementNode).tag === "view")).toBe(2);
    expect(result.count((node) => (node as ElementNode).tag === "heading")).toBe(1);
    expect(
      harness.render("TestCard", { slots: { default: el("item", {}) } }).count((node) => (node as ElementNode).tag === "item")
    ).toBe(1);
  });

  it("works with materialized ComponentDefinitions too", () => {
    const def = defineComponent(badgeSpec as never);
    const harness = createComponentHarness([def] as never[]);
    expect(harness.list()).toEqual(["TestBadge"]);
    expect(harness.render("TestBadge").html).toBe("<p>neutral Badge</p>");
  });
});
