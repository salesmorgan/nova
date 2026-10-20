import { describe, it, expect } from "vitest";
import {
  Tokenizer,
  Parser,
  printNovaComponent,
  novaAttributeToHtmlName,
  collectAccessibilityDiagnostics,
  ARIA_ATTRIBUTES,
  ARIA_ROLES,
  hasAccessibleName,
} from "@nova/language";
import { WebCompiler } from "@nova/web-engine";
import { DiagnosticCodes, getDiagnosticCodeInfo } from "@nova/diagnostics";

function root(src: string) {
  const result = new Parser(new Tokenizer(src).tokenize(), "a11y.nv", 1, 1).parse();
  if (!result.root) throw new Error("expected root");
  return result.root;
}

function a11y(src: string) {
  return collectAccessibilityDiagnostics(root(src), "a11y.nv");
}

function codes(src: string): string[] {
  return a11y(src).map((d) => d.code);
}

describe("GAP-LANG-03 accessibility attribute model", () => {
  it("maps underscore ARIA/data names to spec-valid HTML names", () => {
    expect(novaAttributeToHtmlName("aria_label")).toBe("aria-label");
    expect(novaAttributeToHtmlName("aria_hidden")).toBe("aria-hidden");
    expect(novaAttributeToHtmlName("aria-describedby")).toBe("aria-describedby");
    expect(novaAttributeToHtmlName("data_user_id")).toBe("data-user-id");
    expect(novaAttributeToHtmlName("role")).toBe("role");
    expect(novaAttributeToHtmlName("href")).toBe("href");
  });

  it("collects the WAI-ARIA attribute and role sets", () => {
    expect(ARIA_ATTRIBUTES.has("aria-label")).toBe(true);
    expect(ARIA_ATTRIBUTES.has("aria-hidden")).toBe(true);
    expect(ARIA_ATTRIBUTES.has("aria-nonsense")).toBe(false);
    expect(ARIA_ROLES.has("button")).toBe(true);
    expect(ARIA_ROLES.has("navigation")).toBe(true);
    expect(ARIA_ROLES.has("bogus")).toBe(false);
  });

  it("preserves aria_* attributes through parse and serialization round-trip (parse stays clean)", () => {
    const src =
      'component App { render { button(label: "Close", aria_label: "Close dialog", aria_hidden: "false", role: "button") } }';
    const result = new Parser(new Tokenizer(src).tokenize(), "a11y.nv", 1, 1).parse();
    expect(result.diagnostics).toHaveLength(0);
    expect(result.root).toMatchObject({
      tag: "button",
      attributes: { aria_label: "Close dialog", aria_hidden: "false", role: "button" },
    });

    const printed = printNovaComponent("App", result.root!);
    expect(printed).toContain('aria_label: "Close dialog"');
    expect(printed).toContain('aria_hidden: "false"');
    expect(printed).toContain('role: "button"');
  });

  it("emits aria-* and data-* attributes to HTML (no silent drop)", () => {
    const html = new WebCompiler().compileToHtml(
      root('component App { render { button(label: "Close", aria_label: "Close dialog", data_test: "x") } }'),
      {}
    );
    expect(html).toContain('aria-label="Close dialog"');
    expect(html).toContain('data-test="x"');
    expect(html).not.toContain("aria_label");
  });

  it("warns on unknown aria_* attributes", () => {
    expect(codes('component App { render { button(label: "x", aria_labell: "y") } }')).toContain(
      DiagnosticCodes.LANG_INVALID_ARIA_VALUE
    );
    const diag = a11y('component App { render { button(label: "x", aria_labell: "y") } }').find(
      (d) => d.code === DiagnosticCodes.LANG_INVALID_ARIA_VALUE
    )!;
    expect(diag.severity).toBe("warning");
    expect(diag.impact).toBe("advisory");

    expect(codes('component App { render { button(label: "x", aria_pressed: "true") } }')).not.toContain(
      DiagnosticCodes.LANG_INVALID_ARIA_VALUE
    );
  });

  it("warns on unknown role values", () => {
    expect(codes('component App { render { view(role: "bogusrole") { } } }')).toContain(
      DiagnosticCodes.LANG_INVALID_ARIA_VALUE
    );
    expect(codes('component App { render { view(role: "navigation") { } } }')).not.toContain(
      DiagnosticCodes.LANG_INVALID_ARIA_VALUE
    );
  });

  it("flags interactive elements without an accessible name", () => {
    expect(codes("component App { render { button() } }")).toContain(
      DiagnosticCodes.LANG_MISSING_ACCESSIBLE_NAME
    );
    expect(codes('component App { render { button(label: "Go") } }')).not.toContain(
      DiagnosticCodes.LANG_MISSING_ACCESSIBLE_NAME
    );
    expect(codes('component App { render { link(content: "Home") } }')).not.toContain(
      DiagnosticCodes.LANG_MISSING_ACCESSIBLE_NAME
    );
    expect(codes('component App { render { button(aria_label: "Go") } }')).not.toContain(
      DiagnosticCodes.LANG_MISSING_ACCESSIBLE_NAME
    );
    expect(codes('component App { render { button { text(content: "Go") } } }')).not.toContain(
      DiagnosticCodes.LANG_MISSING_ACCESSIBLE_NAME
    );
  });

  it("requires alt text on images (empty alt allowed as decorative)", () => {
    expect(codes('component App { render { image(src: "a.png") } }')).toContain(
      DiagnosticCodes.LANG_MISSING_ACCESSIBLE_NAME
    );
    expect(codes('component App { render { image(src: "a.png", alt: "A cat") } }')).not.toContain(
      DiagnosticCodes.LANG_MISSING_ACCESSIBLE_NAME
    );
    expect(codes('component App { render { image(src: "a.png", alt: "") } }')).not.toContain(
      DiagnosticCodes.LANG_MISSING_ACCESSIBLE_NAME
    );
  });

  it("reports element-located offsets and exposes hasAccessibleName + catalog metadata", () => {
    const src = "component App { render { button() } }";
    const diags = collectAccessibilityDiagnostics(root(src), "a11y.nv", 3, 7);
    const nameDiag = diags.find((d) => d.code === DiagnosticCodes.LANG_MISSING_ACCESSIBLE_NAME)!;
    expect(nameDiag.documentVersion).toBe(3);
    expect(nameDiag.projectRevision).toBe(7);
    expect(nameDiag.primary?.start).toBe(src.indexOf("button"));

    expect(hasAccessibleName(root('component App { render { button(label: "x") } }'))).toBe(true);

    const info = getDiagnosticCodeInfo(DiagnosticCodes.LANG_MISSING_ACCESSIBLE_NAME)!;
    expect(info.area).toBe("LANG");
    expect(info.defaultSeverity).toBe("warning");
    expect(getDiagnosticCodeInfo(DiagnosticCodes.LANG_INVALID_ARIA_VALUE)!.title.length).toBeGreaterThan(0);
  });
});
