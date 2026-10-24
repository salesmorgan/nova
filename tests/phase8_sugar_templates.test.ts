import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it, expect, afterEach } from "vitest";
import {
  Parser,
  Tokenizer,
  TAG_ALIASES,
} from "@nova/language";
import { WebCompiler } from "@nova/web-engine";
import { initProjectResult, templateSource, TEMPLATE_NAMES, isTemplateName } from "@nova/cli";

const createdDirs: string[] = [];

function parse(source: string) {
  return new Parser(new Tokenizer(source).tokenize(), "test.nv").parse();
}

afterEach(() => {
  for (const dir of createdDirs.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

// ---------------------------------------------------------------------------
// The bare entry - index.nv holds the page content itself
// ---------------------------------------------------------------------------

describe("bare auto-entry (the easy syntax)", () => {
  it("parses a file with a single root element and no wrapper", () => {
    const result = parse('view(class: "page") {\n  h1 "Nova"\n}');
    expect(result.diagnostics).toHaveLength(0);
    expect(result.componentName).toBe("Page");
    expect(result.root?.tag).toBe("view");
  });

  it("accepts if and for blocks as the whole page", () => {
    const ifResult = parse('page { }');
    void ifResult;
    const result = parse('if (authed) {\n  text "Welcome back"\n}');
    expect(result.diagnostics).toHaveLength(0);
    expect(result.componentName).toBe("Page");
  });

  it("accepts for blocks as the whole page", () => {
    const result = parse('for (item in items) {\n  text(content: item.name)\n}');
    expect(result.diagnostics).toHaveLength(0);
  });

  it("still rejects trailing tokens after the single root", () => {
    const result = parse('text "One"\ntext "Two"');
    expect(result.diagnostics.some((d) => d.code === "NOVA-LANG-1001")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Tag aliases and the = attribute separator
// ---------------------------------------------------------------------------

describe("tag aliases (the easy syntax)", () => {
  it("maps btn, img and p to the canonical elements", () => {
    expect(TAG_ALIASES).toMatchObject({ btn: "button", img: "image", p: "text" });
    const result = parse('page {\n  btn "Go"\n}');
    expect(result.diagnostics).toHaveLength(0);
    // `page { }` returns the single root element directly.
    expect(result.root).toMatchObject({ tag: "button", attributes: { label: "Go" } });
  });

  it("presets the heading level from the tag name", () => {
    const result = parse('page { h3 "Level three" }');
    expect(result.diagnostics).toHaveLength(0);
    expect(result.root).toMatchObject({
      tag: "heading",
      attributes: { level: "3" },
    });
    // h2 is heading's native level: no extra attribute.
    const h2 = parse('page { h2 "Native" }').root;
    expect(h2?.attributes?.level).toBeUndefined();
  });

  it("treats an explicit level as a duplicate", () => {
    const result = parse('page { h3(level: 2) "Cheeky" }');
    expect(
      result.diagnostics.some(
        (d) => d.title === "Duplicate attribute" && d.message.includes("level")
      )
    ).toBe(true);
  });

  it("renders the aliased heading level as a real h1/h3 element", () => {
    // `page { }` takes one root, so the two headings live inside a view.
    const parsed = parse('page { view {\n  h1 "Big"\n  h3 "Small"\n} }');
    const html = new WebCompiler().compileToHtml(parsed.root!, { title: "T" });
    expect(html).toContain("<h1>Big</h1>");
    expect(html).toContain("<h3>Small</h3>");
    expect(html).not.toMatch(/ level=/);
  });

  it("starts elements with an alias inside children and as a bare root", () => {
    // Through the bare auto-entry.
    const bare = parse('btn "Buy now"');
    expect(bare.diagnostics).toHaveLength(0);
    expect(bare.root?.tag).toBe("button");
    // Inside another element's children.
    const nested = parse('view(class: "card") {\n  img(src: "a.png", alt: "")\n}');
    expect(nested.diagnostics).toHaveLength(0);
    const firstChild = nested.root?.children?.[0];
    expect((firstChild as { tag?: string }).tag).toBe("image");
  });
});

describe("= attribute separator (the easy syntax)", () => {
  it("accepts class=card without quotes", () => {
    const result = parse('page { view(class=hero, data_id=x) { text "x" } }');
    expect(result.diagnostics).toHaveLength(0);
    expect(result.root).toMatchObject({
      attributes: { class: "hero", data_id: "x" },
    });
  });

  it("accepts string and number values with =, exactly like :", () => {
    const r2 = parse('page { view(style_color=red) { text "x" } }');
    expect(r2.diagnostics).toHaveLength(0);
    expect(r2.root?.styles).toMatchObject({ color: "red" });
  });

  it("keeps reporting a missing separator", () => {
    const result = parse('page { view(class) }');
    expect(result.diagnostics.some((d) => d.title === "Missing colon in attribute")).toBe(true);
  });
});

describe("the easy syntax leaves the classic syntax untouched", () => {
  it("still parses components, page blocks and named attributes", () => {
    expect(
      parse('component App { render { view(class: "a") { text(content: "Hi") } } }').diagnostics
    ).toHaveLength(0);
    expect(parse('page { text(content: "Hi") }').diagnostics).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// The templates
// ---------------------------------------------------------------------------

describe("starter templates", () => {
  it("lists the known templates", () => {
    expect(TEMPLATE_NAMES).toEqual(["classic", "blank", "landing", "blog"]);
    expect(isTemplateName("landing")).toBe(true);
    expect(isTemplateName("portfolio")).toBe(false);
  });

  it("every template parses with no diagnostics", () => {
    for (const name of TEMPLATE_NAMES) {
      const source = templateSource(name);
      expect(source, name).toBeTruthy();
      const result = parse(source!);
      expect(result.diagnostics.map((d) => d.title), name).toEqual([]);
    }
  });

  it("the easy templates use the bare entry, the classic one keeps the wrapper", () => {
    expect(templateSource("blank")!.startsWith("// Edit")).toBe(true);
    // Landing and blog are bare entries; classic keeps the component wrapper.
    for (const name of ["blank", "landing", "blog"] as const) {
      expect(templateSource(name)!.startsWith("component"), name).toBe(false);
    }
    expect(templateSource("classic")!).toContain("component App {");
  });

  it("nova init scaffolds every template and validates the name", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "nova-templates-"));
    createdDirs.push(root);

    for (const name of ["classic", "blank", "landing", "blog"] as const) {
      const result = initProjectResult(root, `proj-${name}`, { template: name });
      expect(result.ok, name).toBe(true);
      const source = fs.readFileSync(path.join(root, `proj-${name}`, "src", "index.nv"), "utf-8");
      expect(source).toBe(templateSource(name));
      const manifest = JSON.parse(
        fs.readFileSync(path.join(root, `proj-${name}`, "nova.project.json"), "utf-8")
      );
      expect(manifest.entry).toBe("src/index.nv");
    }

    const bad = initProjectResult(root, "proj-nope", { template: "portfolio" });
    expect(bad.ok).toBe(false);
    expect(bad.exitCode).toBe(2);

    // The default (no options) stays the classic sample.
    const defaultResult = initProjectResult(root, "proj-default");
    expect(defaultResult.ok).toBe(true);
    expect(
      fs.readFileSync(path.join(root, "proj-default", "src", "index.nv"), "utf-8")
    ).toContain("component App {");
  });
});
