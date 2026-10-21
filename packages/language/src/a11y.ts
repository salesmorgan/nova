import { DiagnosticCodes } from "@nova/diagnostics";
import type { Diagnostic } from "@nova/diagnostics";
import type { ElementNode } from "@nova/project-model";

/**
 * The accessibility audit (F-41).
 *
 * The compiler already knows the ARIA rules; the audit adds the ones a
 * compiler cannot see on its own - the things a page gets wrong as a whole:
 * an image without an alternative, a heading that skips a level, a control
 * with no name, a page with no `h1`, a duplicate id.
 *
 * The rules run over the **element tree**, not over the rendered HTML, so
 * the audit is exact and needs no HTML parser.
 */

/** The elements that name a form control. */
const FORM_CONTROLS = new Set(["input", "select", "textarea"]);

/** The elements that must have an accessible name. */
const NEEDS_NAME = new Set(["button", "link"]);

export interface A11yAuditOptions {
  /** The file the tree came from. */
  uri: string;
  /** The document version. */
  version?: number;
  /** The project revision. */
  projectRevision?: number;
}

function textContentOf(node: ElementNode): string {
  let out = "";
  for (const child of node.children || []) {
    if (typeof child === "string") out += child;
    else if (child) out += textContentOf(child);
  }
  return out.trim();
}

function hasNameAttribute(node: ElementNode, allowContent = false): boolean {
  const attributes = node.attributes || {};
  for (const key of Object.keys(attributes)) {
    const name = key.toLowerCase();
    if (name === "content" && allowContent) {
      const value = String(attributes[key] ?? "").trim();
      if (value !== "") return true;
    }
    if (name === "alt" || name === "aria-label" || name === "label" || name === "title") {
      const value = String(attributes[key] ?? "").trim();
      // An empty alt is a valid name for a decorative image.
      if (name === "alt" && value === "") return true;
      if (value !== "") return true;
    }
  }
  return false;
}

function diagnostic(
  options: A11yAuditOptions,
  id: string,
  title: string,
  message: string,
  severity: "error" | "warning",
  anchor: string,
  node: ElementNode
): Diagnostic {
  const start = 0;
  const end = start + (node.tag ? node.tag.length : 0);
  return {
    id,
    code: DiagnosticCodes.LANG_A11Y_ISSUE,
    severity,
    impact: severity === "error" ? "blocking" : "advisory",
    recovery: "continue",
    origin: "nova-language",
    title,
    message,
    fingerprint: `fp:${DiagnosticCodes.LANG_A11Y_ISSUE}:${options.uri}:${anchor}`,
    projectRevision: options.projectRevision ?? 0,
    documentVersion: options.version ?? 1,
    primary: { uri: options.uri, start, end },
  };
}

/**
 * Audit a parsed element tree for accessibility.
 *
 * The findings are ordered by severity: the errors first, so a CI job fails
 * on the things that actually break a page for a person.
 */
export function collectPageAccessibilityDiagnostics(
  root: ElementNode,
  options: A11yAuditOptions
): Diagnostic[] {
  const out: Diagnostic[] = [];
  const seenIds = new Set<string>();
  const headingLevels: number[] = [];
  let hasMain = false;
  let hasH1 = false;
  let inField = false;
  let tableHasHeader = false;
  let tableDepth = 0;

  const walk = (node: ElementNode, fieldDepth: number): void => {
    const tag = String(node.tag || "").toLowerCase();
    const attributes = node.attributes || {};
    const nextFieldDepth = tag === "field" ? fieldDepth + 1 : fieldDepth;

    // A duplicate id breaks every label and every ARIA reference.
    const id = attributes.id !== undefined ? String(attributes.id).trim() : "";
    if (id) {
      if (seenIds.has(id)) {
        out.push(
          diagnostic(
            options,
            `diag-a11y-duplicate-id-${node.id}`,
            "Duplicate id",
            `The id '${id}' is used more than once, so a label or an ARIA reference can only point at one of them.`,
            "error",
            `duplicate-id:${id}`,
            node
          )
        );
      }
      seenIds.add(id);
    }

    // An image needs an alternative.
    if (tag === "image" && !hasNameAttribute(node)) {
      out.push(
        diagnostic(
          options,
          `diag-a11y-image-alt-${node.id}`,
          "Image without an alternative text",
          "An image needs an 'alt'. Use alt: \"\" when the image is decorative.",
          "error",
          `image-alt:${node.id}`,
          node
        )
      );
    }

    // A heading must not skip a level.
    if (tag === "heading") {
      const raw = attributes.level !== undefined ? Number(attributes.level) : 2;
      const level = Number.isInteger(raw) && raw >= 1 && raw <= 6 ? raw : 2;
      headingLevels.push(level);
      if (level === 1) hasH1 = true;
      const previous = headingLevels[headingLevels.length - 2];
      if (previous !== undefined && level > previous + 1) {
        out.push(
          diagnostic(
            options,
            `diag-a11y-heading-skip-${node.id}`,
            "Heading level skipped",
            `The heading goes from h${previous} to h${level}. A heading level must not be skipped.`,
            "warning",
            `heading-skip:${previous}-${level}`,
            node
          )
        );
      }
    }

    // A form control needs a name.
    if (FORM_CONTROLS.has(tag) && fieldDepth === 0 && !hasNameAttribute(node)) {
      out.push(
        diagnostic(
          options,
          `diag-a11y-control-name-${node.id}`,
          "Form control without a name",
          `A <${tag}> needs a label: wrap it in a field, or give it an 'aria-label'.`,
          "error",
          `control-name:${tag}:${node.id}`,
          node
        )
      );
    }

    // A button and a link need a name.
    if (NEEDS_NAME.has(tag) && !hasNameAttribute(node, true) && textContentOf(node) === "") {
      out.push(
        diagnostic(
          options,
          `diag-a11y-empty-name-${node.id}`,
          `A <${tag}> without a name`,
          `A <${tag}> needs text, an 'aria-label' or a 'title', or a screen reader announces nothing.`,
          "error",
          `empty-name:${tag}:${node.id}`,
          node
        )
      );
    }

    // A positive tabindex reorders the focus for everybody.
    const tabindex = attributes.tabindex !== undefined ? Number(attributes.tabindex) : NaN;
    if (Number.isFinite(tabindex) && tabindex > 0) {
      out.push(
        diagnostic(
          options,
          `diag-a11y-tabindex-${node.id}`,
          "Positive tabindex",
          "A positive tabindex takes the element out of the natural focus order. Use 0, or the natural order.",
          "warning",
          `tabindex:${tabindex}`,
          node
        )
      );
    }

    if (tag === "main") hasMain = true;
    if (tag === "table") {
      tableDepth++;
      tableHasHeader = false;
    }
    if (tag === "row" && tableDepth > 0) {
      const cells = (node.children || []).filter(
        (child) => typeof child !== "string" && String(child?.tag || "").toLowerCase() === "header"
      );
      if (cells.length > 0) tableHasHeader = true;
    }
    if (tag === "table" && tableDepth > 0) {
      // The table's own children are walked below; the check happens when the
      // table's children are done, so it is recorded here and verified after.
    }

    for (const child of node.children || []) {
      if (typeof child === "string") continue;
      if (child) walk(child, nextFieldDepth);
    }

    if (tag === "table") {
      tableDepth--;
      if (!tableHasHeader) {
        out.push(
          diagnostic(
            options,
            `diag-a11y-table-header-${node.id}`,
            "Table without a header row",
            "A table needs a header row, so a screen reader can say what each column is.",
            "warning",
            `table-header:${node.id}`,
            node
          )
        );
      }
    }
  };

  walk(root, 0);

  if (!hasH1) {
    out.push(
      diagnostic(
        options,
        "diag-a11y-no-h1",
        "No h1 on the page",
        "A page needs exactly one h1 - it is the page's name.",
        "warning",
        "no-h1",
        root
      )
    );
  }
  if (!hasMain) {
    out.push(
      diagnostic(
        options,
        "diag-a11y-no-main",
        "No main landmark",
        "A page needs a <main> landmark, so a screen reader can skip straight to the content.",
        "warning",
        "no-main",
        root
      )
    );
  }

  // The errors first: a CI job fails on the things that break a page.
  out.sort((a, b) => (a.severity === b.severity ? 0 : a.severity === "error" ? -1 : 1));
  return out;
}
