import { describe, it, expect } from "vitest";
import { Tokenizer, Parser, collectPageAccessibilityDiagnostics } from "@nova/language";
import { a11yProjectResult } from "@nova/cli";
import * as path from "node:path";

function audit(src: string) {
  const parsed = new Parser(new Tokenizer(src).tokenize(), "App.nv", 1, 1).parse();
  if (!parsed.root) throw new Error("expected a root element");
  return collectPageAccessibilityDiagnostics(parsed.root, { uri: "App.nv", version: 1, projectRevision: 1 });
}

function titles(src: string): string[] {
  return audit(src).map((finding) => finding.title);
}

describe("the accessibility audit", () => {
  it("accepts a page that does everything right", () => {
    const findings = audit(
      'component App { render { main { heading(level: 1, content: "Title") image(src: "a.png", alt: "A chart") button(onClick: "x", content: "Save") field(label: "Email") { input(name: "email") } } } }'
    );
    expect(findings.filter((finding) => finding.severity === "error")).toHaveLength(0);
  });

  it("catches an image without an alternative", () => {
    expect(titles('component App { render { main { heading(level: 1, content: "T") image(src: "a.png") } } }')).toContain(
      "Image without an alternative text"
    );
  });

  it("accepts a decorative image with an empty alt", () => {
    const findings = audit(
      'component App { render { main { heading(level: 1, content: "T") image(src: "a.png", alt: "") } } }'
    );
    expect(findings.filter((finding) => finding.severity === "error")).toHaveLength(0);
  });

  it("catches a heading that skips a level", () => {
    expect(
      titles('component App { render { main { heading(level: 1, content: "T") heading(level: 3, content: "B") } } }')
    ).toContain("Heading level skipped");
  });

  it("catches a control without a name", () => {
    expect(titles('component App { render { main { heading(level: 1, content: "T") input(name: "e") } } }')).toContain(
      "Form control without a name"
    );
  });

  it("accepts a control inside a field", () => {
    const findings = audit(
      'component App { render { main { heading(level: 1, content: "T") field(label: "Email") { input(name: "e") } } } }'
    );
    expect(findings.filter((finding) => finding.severity === "error")).toHaveLength(0);
  });

  it("catches a button with no name", () => {
    expect(titles('component App { render { main { heading(level: 1, content: "T") button(onClick: "x") } } }')).toContain(
      "A <button> without a name"
    );
  });

  it("catches a duplicate id", () => {
    expect(
      titles(
        'component App { render { main { heading(level: 1, content: "T") text(content: "a", id: "x") text(content: "b", id: "x") } } }'
      )
    ).toContain("Duplicate id");
  });

  it("catches a positive tabindex", () => {
    expect(
      titles('component App { render { main { heading(level: 1, content: "T") link(href: "/a", content: "A", tabindex: "3") } } }')
    ).toContain("Positive tabindex");
  });

  it("asks for an h1 and a main landmark", () => {
    const found = titles('component App { render { view { text(content: "x") } } }');
    expect(found).toContain("No h1 on the page");
    expect(found).toContain("No main landmark");
  });

  it("catches a table without a header row", () => {
    expect(
      titles(
        'component App { render { main { heading(level: 1, content: "T") table { row { cell { text(content: "a") } } } } } }'
      )
    ).toContain("Table without a header row");
  });

  it("accepts a table with a header row", () => {
    const findings = audit(
      'component App { render { main { heading(level: 1, content: "T") table { row { header { text(content: "Name") } } row { cell { text(content: "a") } } } } } } }'
    );
    expect(findings.filter((finding) => finding.title === "Table without a header row")).toHaveLength(0);
  });

  it("puts the errors first", () => {
    const findings = audit('component App { render { view { image(src: "a.png") } } }');
    expect(findings[0].severity).toBe("error");
  });
});

describe("the a11y command", () => {
  const fixtures = path.join(process.cwd(), "tests", "fixtures");

  it("passes a clean project", () => {
    const result = a11yProjectResult(path.join(fixtures, "a11y-clean"));
    expect(result.ok).toBe(true);
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain("No accessibility problems found");
  });

  it("fails a project with problems", () => {
    const result = a11yProjectResult(path.join(fixtures, "a11y-broken"));
    expect(result.ok).toBe(false);
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("Image without an alternative text");
    expect(result.output).toContain("Duplicate id");
  });

  it("reports as JSON", () => {
    const result = a11yProjectResult(path.join(fixtures, "a11y-broken"), { json: true });
    const body = JSON.parse(result.output);
    expect(body.success).toBe(false);
    expect(body.errors).toBeGreaterThan(0);
    expect(Array.isArray(body.findings)).toBe(true);
  });

  it("refuses to run outside a project", () => {
    const result = a11yProjectResult(path.join(process.cwd(), "does-not-exist-xyz"));
    expect(result.ok).toBe(false);
    expect(result.exitCode).toBe(2);
  });
});
