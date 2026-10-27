/**
 * @nova/language
 * Incremental, cancellation-aware Tokenizer, AST parser, and Diagnostics Emitter
 * for Nova declarative component templates (.nv files).
 */

import { CancellationToken } from "@nova/core";
import { CodeAction, Diagnostic, DiagnosticCodes } from "@nova/diagnostics";
import { ElementNode } from "@nova/project-model";

import { tokenizeViaKernel } from "./kernel.js";

export * from "./kernel.js";
export * from "./a11y.js";

export type TokenType =
  | "KEYWORD"
  | "IDENTIFIER"
  | "STRING"
  | "NUMBER"
  | "LBRACE"
  | "RBRACE"
  | "LPAREN"
  | "RPAREN"
  | "COLON"
  | "COMMA"
  | "EQUALS"
  | "OPERATOR"
  | "DOT"
  | "ERROR"
  | "EOF";

export type QuoteChar = "\"" | "'";

export interface Token {
  type: TokenType;
  value: string;
  start: number;
  end: number;
  error?: "UNTERMINATED_STRING" | "UNEXPECTED_TOKEN";
  /** Opening quote for STRING / unterminated-string ERROR tokens. */
  quote?: QuoteChar;
}

export interface NovaElementSpec {
  /** HTML5 element the Nova tag compiles to. */
  html: string;
  /** Void (self-closing) HTML element: carries no children. */
  void: boolean;
}

/**
 * Built-in element catalog (GAP-LANG-01). This is the single source of truth
 * shared by the language surface and the renderer, so the recognized-tag set
 * and the HTML5 tag mapping can never drift apart. Custom components (PascalCase)
 * are resolved separately and are intentionally absent here.
 */
export const NOVA_ELEMENT_CATALOG: Record<string, NovaElementSpec> = {
  // Structural containers (div-like)
  view: { html: "div", void: false },
  container: { html: "div", void: false },
  card: { html: "div", void: false },
  grid: { html: "div", void: false },
  // Semantic HTML5 landmarks
  section: { html: "section", void: false },
  nav: { html: "nav", void: false },
  header: { html: "header", void: false },
  footer: { html: "footer", void: false },
  main: { html: "main", void: false },
  aside: { html: "aside", void: false },
  article: { html: "article", void: false },
  // Text & inline
  text: { html: "p", void: false },
  heading: { html: "h2", void: false },
  link: { html: "a", void: false },
  // Controls & forms
  button: { html: "button", void: false },
  label: { html: "label", void: false },
  input: { html: "input", void: true },
  textarea: { html: "textarea", void: false },
  select: { html: "select", void: false },
  option: { html: "option", void: false },
  form: { html: "form", void: false },
  // Lists
  list: { html: "ul", void: false },
  item: { html: "li", void: false },
  // Media
  image: { html: "img", void: true },
  video: { html: "video", void: false },
  audio: { html: "audio", void: false },
  svg: { html: "svg", void: false },
  // External library injection: `script(src: "https://cdn...")` or an inline
  // `script { "..." }` block. The content of a script element is emitted raw
  // (it is code, not text), and the page's CSP decides which hosts load.
  script: { html: "script", void: false },
  // F-82 islands: `widget(src: "src/islands/counter.ts")` mounts a TS-driven
  // island. The build bundles the entry and the runtime boots it into this
  // div; element children render as the no-JS fallback.
  widget: { html: "div", void: false },
  // F-54: `model(src: "assets/models/scene.glb")` renders a 3D viewer mount.
  // The build bundles the official model-viewer island (Nova ships it) and the
  // runtime hosts Three.js inside it; the project must have three installed
  // (`nova add three --scaffold model-viewer` does both). Element children
  // render as the no-JS fallback.
  model: { html: "div", void: false },
  // F-55 v1: a declarative scene graph. A `scene3d` element's children are
  // not HTML: `camera`, `light` and `object` nodes compile into one scene
  // JSON graph (`data-nova-scene-props`) that the official scene viewer
  // island (Nova ships it, the project's own three drives it) builds and
  // renders. Without JS the element stays a labeled mount.
  scene3d: { html: "div", void: false },
  camera: { html: "div", void: false },
  light: { html: "div", void: false },
  object: { html: "div", void: false },
  // F-55 v3: a `timeline` child of a scene3d carries `track` children. Both
  // render as plain divs; the scene graph compiles them away like camera/light.
  timeline: { html: "div", void: false },
  track: { html: "div", void: false },
  // F-84 CSS pipeline: `stylesheet(src: "src/styles/theme.css")` links a CSS
  // entry. The build bundles the sheet (imports resolved + minified) and the
  // link href is rewritten to the bundled asset path.
  stylesheet: { html: "link", void: true },
  // The component kit (GAP-APP-01 / F-06). These carry structure:
  // the compiler turns them into more than one HTML node.
  field: { html: "div", void: false },
  icon: { html: "svg", void: false },
  dialog: { html: "div", void: false },
  stat: { html: "div", void: false },
  badge: { html: "span", void: false },
  // Tables
  table: { html: "table", void: false },
  row: { html: "tr", void: false },
  cell: { html: "td", void: false },
};

export const NOVA_ELEMENT_TAGS = new Set(Object.keys(NOVA_ELEMENT_CATALOG));

/**
 * The options a `for` loop may carry after the collection expression:
 * `for (item in items, virtual: "40", overscan: "5")`.
 */
export const NOVA_FOR_OPTIONS = ["virtual", "overscan"] as const;

export function isVoidElement(tag: string): boolean {
  return NOVA_ELEMENT_CATALOG[tag.toLowerCase()]?.void === true;
}

/**
 * WAI-ARIA 1.2 state/property attributes, given in canonical `aria-*` form.
 * Nova authors spell them with an underscore (`aria_label`); the renderer maps
 * the underscore to a hyphen so the emitted HTML is spec-valid. This set is the
 * single source of truth for accessibility validation.
 */
export const ARIA_ATTRIBUTES: ReadonlySet<string> = new Set([
  "aria-activedescendant", "aria-atomic", "aria-autocomplete", "aria-braillelabel",
  "aria-brailleroledescription", "aria-busy", "aria-checked", "aria-colcount",
  "aria-colindex", "aria-colindextext", "aria-colspan", "aria-controls",
  "aria-current", "aria-describedby", "aria-description", "aria-details",
  "aria-disabled", "aria-dropeffect", "aria-errormessage", "aria-expanded",
  "aria-flowto", "aria-grabbed", "aria-haspopup", "aria-hidden", "aria-invalid",
  "aria-keyshortcuts", "aria-label", "aria-labelledby", "aria-level", "aria-live",
  "aria-modal", "aria-multiline", "aria-multiselectable", "aria-orientation",
  "aria-owns", "aria-placeholder", "aria-posinset", "aria-pressed", "aria-readonly",
  "aria-relevant", "aria-required", "aria-roledescription", "aria-rowcount",
  "aria-rowindex", "aria-rowindextext", "aria-rowspan", "aria-selected",
  "aria-setsize", "aria-sort", "aria-valuemax", "aria-valuemin", "aria-valuenow",
  "aria-valuetext",
]);

/** Recognized WAI-ARIA role values (ARIA in HTML / WAI-ARIA 1.2). */
export const ARIA_ROLES: ReadonlySet<string> = new Set([
  "alert", "alertdialog", "application", "article", "banner", "blockquote", "button",
  "caption", "cell", "checkbox", "code", "columnheader", "combobox", "complementary",
  "contentinfo", "definition", "deletion", "dialog", "directory", "document",
  "emphasis", "feed", "figure", "form", "generic", "grid", "gridcell", "group",
  "heading", "img", "insertion", "link", "list", "listbox", "listitem", "log", "main",
  "marquee", "math", "menu", "menubar", "menuitem", "menuitemcheckbox",
  "menuitemradio", "meter", "navigation", "none", "note", "option", "paragraph",
  "presentation", "progressbar", "radio", "radiogroup", "region", "row", "rowgroup",
  "rowheader", "scrollbar", "search", "searchbox", "separator", "slider", "spinbutton",
  "status", "strong", "subscript", "superscript", "switch", "tab", "table", "tablist",
  "tabpanel", "term", "textbox", "time", "timer", "toolbar", "tooltip", "tree",
  "treegrid", "treeitem",
]);

/**
 * Map a Nova author-facing attribute name to its HTML attribute name.
 * `aria_label` -> `aria-label`, `data_user_id` -> `data-user-id`. All other
 * names are returned unchanged. Kept in the language package so validation and
 * rendering agree on a single definition.
 */
export function novaAttributeToHtmlName(name: string): string {
  if (name.startsWith("aria_")) return "aria-" + name.slice(5).replace(/_/g, "-");
  if (name.startsWith("data_")) return "data-" + name.slice(5).replace(/_/g, "-");
  return name;
}

/** Built-in elements that must expose a programmatically determinable name. */
export const ACCESSIBLE_NAME_TAGS: ReadonlySet<string> = new Set(["button", "link"]);

/**
 * Positional content shorthand (GAP-LANG-02). A leading string literal maps to
 * the element's primary text attribute, e.g. `text "Hello"` === `text(content: "Hello")`
 * and `button "Save"` === `button(label: "Save")`. Only these content-bearing
 * elements accept a positional argument; all others require explicit attributes.
 */
export const POSITIONAL_CONTENT_ATTR: Readonly<Record<string, string>> = Object.freeze({
  text: "content",
  heading: "content",
  label: "content",
  option: "content",
  item: "content",
  cell: "content",
  link: "content",
  button: "label",
});

/**
 * Tag aliases (the easy-syntax shelf). A short alias parses to the canonical
 * element tag, so everything downstream — validation, rendering, the
 * serializer, the Studio — only ever sees canonical names.
 *
 * `h1`..`h5` become `heading` with a preset `level` attribute; the renderer
 * emits the matching `h<n>` element. `h2` needs no level (heading's default).
 */
export const TAG_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  btn: "button",
  img: "image",
  p: "text",
  h1: "heading",
  h2: "heading",
  h3: "heading",
  h4: "heading",
  h5: "heading",
});

/**
 * Whether a node exposes an accessible name through text content or a label-ish
 * attribute. Used by the accessibility validation pass (GAP-LANG-03). Intended
 * to avoid false positives, so any visible descendant text counts.
 */
export function hasAccessibleName(node: ElementNode): boolean {
  const attrs = node.attributes || {};
  for (const key of ["label", "content", "title", "alt", "aria_label", "aria-label"]) {
    const value = attrs[key];
    if (value !== undefined && String(value).trim() !== "") return true;
  }
  for (const child of node.children) {
    if (typeof child === "string") {
      if (child.trim() !== "") return true;
      continue;
    }
    if (child.tag === "text") {
      const content = child.attributes?.content;
      if (content !== undefined && String(content).trim() !== "") return true;
    } else if (hasAccessibleName(child)) {
      return true;
    }
  }
  return false;
}

function sourceOffsetFromNodeId(node: ElementNode): number {
  const match = /-(\d+)$/.exec(node.id || "");
  return match ? Number(match[1]) : 0;
}

/**
 * Collect accessibility (GAP-LANG-03) diagnostics for a parsed element tree.
 * Kept separate from {@link Parser.parse} so syntax/semantic parse output stays
 * stable for round-trip and fuzz invariants; callers that lint (e.g. `nova check`)
 * merge this into their diagnostic stream.
 */
export function collectAccessibilityDiagnostics(
  root: ElementNode,
  uri: string,
  version = 1,
  projectRevision = 0
): Diagnostic[] {
  const out: Diagnostic[] = [];
  const stack: ElementNode[] = [root];

  while (stack.length > 0) {
    const node = stack.pop()!;
    const start = sourceOffsetFromNodeId(node);
    const end = start + (node.tag ? node.tag.length : 0);
    const tag = node.tag;

    for (const [key, value] of Object.entries(node.attributes || {})) {
      const htmlName = novaAttributeToHtmlName(key);
      if (htmlName.startsWith("aria-") && !ARIA_ATTRIBUTES.has(htmlName)) {
        out.push({
          id: `diag-aria-attr-${node.id}-${key}`,
          code: DiagnosticCodes.LANG_INVALID_ARIA_VALUE,
          severity: "warning",
          impact: "advisory",
          recovery: "continue",
          origin: "nova-language",
          title: "Invalid ARIA attribute",
          message: `'${key}' is not a recognized WAI-ARIA attribute and will be ignored by assistive technology.`,
          fingerprint: createFingerprint(DiagnosticCodes.LANG_INVALID_ARIA_VALUE, uri, `aria-attr:${tag}:${key}`),
          projectRevision,
          documentVersion: version,
          primary: { uri, start, end },
        });
      } else if (
        key === "role" &&
        typeof value === "string" &&
        value.trim() !== "" &&
        !ARIA_ROLES.has(value.trim())
      ) {
        out.push({
          id: `diag-aria-role-${node.id}`,
          code: DiagnosticCodes.LANG_INVALID_ARIA_VALUE,
          severity: "warning",
          impact: "advisory",
          recovery: "continue",
          origin: "nova-language",
          title: "Invalid ARIA role",
          message: `'${value}' is not a recognized WAI-ARIA role.`,
          fingerprint: createFingerprint(DiagnosticCodes.LANG_INVALID_ARIA_VALUE, uri, `aria-role:${tag}:${value}`),
          projectRevision,
          documentVersion: version,
          primary: { uri, start, end },
        });
      }
    }

    if (ACCESSIBLE_NAME_TAGS.has(tag) && !hasAccessibleName(node)) {
      out.push({
        id: `diag-a11y-name-${node.id}`,
        code: DiagnosticCodes.LANG_MISSING_ACCESSIBLE_NAME,
        severity: "warning",
        impact: "advisory",
        recovery: "continue",
        origin: "nova-language",
        title: "Missing accessible name",
        message: `<${tag}> has no accessible name; assistive technology cannot announce it.`,
        fingerprint: createFingerprint(DiagnosticCodes.LANG_MISSING_ACCESSIBLE_NAME, uri, `a11y-name:${tag}:${node.id}`),
        projectRevision,
        documentVersion: version,
        primary: { uri, start, end },
      });
    } else if (tag === "image") {
      const attrs = node.attributes || {};
      const hasAlt = attrs["alt"] !== undefined || attrs["aria_label"] !== undefined || attrs["aria-label"] !== undefined;
      if (!hasAlt) {
        out.push({
          id: `diag-a11y-alt-${node.id}`,
          code: DiagnosticCodes.LANG_MISSING_ACCESSIBLE_NAME,
          severity: "warning",
          impact: "advisory",
          recovery: "continue",
          origin: "nova-language",
          title: "Missing image alternative text",
          message: `Image <${tag}> is missing an 'alt' attribute; add alt text (or alt: "" if decorative).`,
          fingerprint: createFingerprint(DiagnosticCodes.LANG_MISSING_ACCESSIBLE_NAME, uri, `a11y-alt:${tag}:${node.id}`),
          projectRevision,
          documentVersion: version,
          primary: { uri, start, end },
        });
      }
    }

    for (const child of node.children) {
      if (typeof child !== "string") stack.push(child);
    }
  }

  return out;
}

/**
 * Structural lint rules (F-09), kept separate from the parser output so both
 * `nova lint` and future editors can run them over any element tree.
 */
export const DEFAULT_LINT_MAX_DEPTH = 32;

export interface LintDiagnosticsOptions {
  /** Maximum nesting depth the tree may reach (default {@link DEFAULT_LINT_MAX_DEPTH}). */
  maxDepth?: number;
  version?: number;
  projectRevision?: number;
}

/**
 * Collect structural lint diagnostics over an element tree:
 * depth limit (NOVA-LANG-2009), duplicate attribute keys (NOVA-LANG-2010) and
 * unknown non-PascalCase elements (NOVA-LANG-2011). The walk is iterative and
 * bounded: children of each node are visited once, and nesting deeper than
 * the limit is not descended further than the rule needs.
 */
export function collectLintDiagnostics(
  root: ElementNode,
  uri: string,
  options: LintDiagnosticsOptions = {}
): Diagnostic[] {
  const maxDepth = options.maxDepth ?? DEFAULT_LINT_MAX_DEPTH;
  const version = options.version ?? 1;
  const projectRevision = options.projectRevision ?? 0;
  const out: Diagnostic[] = [];
  const stack: Array<{ node: ElementNode; depth: number }> = [{ node: root, depth: 0 }];

  const lintDiagnostic = (
    id: string,
    code: string,
    title: string,
    message: string,
    fingerprintAnchor: string,
    node: ElementNode
  ): Diagnostic => {
    const start = sourceOffsetFromNodeId(node);
    return {
      id,
      code,
      severity: "warning",
      impact: "advisory",
      recovery: "continue",
      origin: "nova-language",
      title,
      message,
      fingerprint: createFingerprint(code, uri, fingerprintAnchor),
      projectRevision,
      documentVersion: version,
      primary: { uri, start, end: start + (node.tag ? node.tag.length : 0) },
    };
  };

  while (stack.length > 0) {
    const { node, depth } = stack.pop()!;
    const tag = node.tag;

    if (depth > maxDepth) {
      out.push(
        lintDiagnostic(
          `diag-lint-depth-${node.id}`,
          DiagnosticCodes.LANG_TREE_DEPTH_EXCEEDED,
          "Element tree exceeds the depth limit",
          `Element <${tag}> sits at nesting depth ${depth}, beyond the lint limit of ${maxDepth}; deeply nested trees are hard to edit and slow to render.`,
          `lint-depth:${node.id}`,
          node
        )
      );
    }

    // Duplicate property keys cannot normally survive the parser (it reports
    // them), but hand-constructed trees and merge paths must not slip through
    // unchecked, so the rule re-verifies every node (case-insensitively:
    // emitted HTML attribute names differ only in casing).
    const seen = new Map<string, string>();
    for (const key of Object.keys(node.attributes || {})) {
      const lower = key.toLowerCase();
      const prior = seen.get(lower);
      if (prior !== undefined) {
        out.push(
          lintDiagnostic(
            `diag-lint-dup-attr-${node.id}-${prior}-${key}`,
            DiagnosticCodes.LANG_DUPLICATE_ATTRIBUTE,
            "Duplicate attribute name",
            `Attribute '${key}' duplicates '${prior}' on <${tag}>; the last value wins and the others are discarded.`,
            `lint-dup-attr:${node.id}:${lower}`,
            node
          )
        );
      } else {
        seen.set(lower, key);
      }
    }

    const isBuiltIn = NOVA_ELEMENT_TAGS.has(tag.toLowerCase());
    const isControlBlock = tag === "if" || tag === "for" || tag === "else";
    if (!isBuiltIn && !isControlBlock && !/^[A-Z]/.test(tag)) {
      const start = sourceOffsetFromNodeId(node);
      const diagnostic = lintDiagnostic(
        `diag-lint-unknown-el-${node.id}`,
        DiagnosticCodes.LANG_UNKNOWN_ELEMENT,
        "Unknown element will render as a div",
        `Element <${tag}> is not in the Nova element catalog and is not a custom component (PascalCase); it will render as a plain <div>.`,
        `lint-unknown-el:${node.id}:${tag}`,
        node
      );
      // The fix renames the element to `view`: layout is preserved and the
      // children stay put, but it changes semantics, so it ships as a
      // review-risk fix like the raw-style conversion.
      diagnostic.fixes = [
        {
          id: `fix-unknown-el-${node.id}`,
          title: `Rename <${tag}> to <view>`,
          kind: "quickfix",
          risk: "review",
          preferred: true,
          applicability: "exact",
          previewSummary: "<view> replaces <" + tag + ">; children and attributes are kept.",
          edits: [
            {
              uri,
              start,
              end: start + (node.tag ? node.tag.length : 0),
              newText: "view",
              expectedDocumentVersion: version,
            },
          ],
        },
      ];
      out.push(diagnostic);
    }

    for (const child of node.children) {
      if (typeof child !== "string") stack.push({ node: child, depth: depth + 1 });
    }
  }

  return out;
}

const COMPONENT_NAME_RE = /^[A-Z][a-zA-Z0-9_]*$/;
const EOF_TOKEN: Token = { type: "EOF", value: "", start: 0, end: 0 };

function isElementStartToken(tok: Token): boolean {
  if (tok.type !== "KEYWORD" && tok.type !== "IDENTIFIER") return false;
  // Gap-LANG-02: the short aliases start elements too (`btn`, `h1`, ...).
  return (
    NOVA_ELEMENT_TAGS.has(tok.value) ||
    Object.prototype.hasOwnProperty.call(TAG_ALIASES, tok.value) ||
    COMPONENT_NAME_RE.test(tok.value)
  );
}

// Join collected expression parts with single spaces, but glue member-access dots to their
// operands (e.g. `user.role`, not `user . role`) so downstream evaluation can resolve paths.
function joinExpressionParts(parts: string[]): string {
  let out = "";
  for (const p of parts) {
    if (p === ".") {
      out = out.replace(/\s+$/, "") + ".";
    } else if (out.endsWith(".")) {
      out += p;
    } else {
      out += (out ? " " : "") + p;
    }
  }
  return out.trim();
}

/**
 * Convert a raw CSS-like style string ("color: red; font-size: 12px") into Nova's
 * structured form ("style_color: \"red\", style_font_size: \"12px\"").
 * Returns undefined when the string cannot be safely decomposed into key/value pairs.
 */
function parseRawStyleToProperties(raw: string): { text: string; count: number } | undefined {
  if (!raw || !raw.trim()) return undefined;
  const parts = raw
    .split(";")
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  if (parts.length === 0) return undefined;
  const out: string[] = [];
  for (const part of parts) {
    const idx = part.indexOf(":");
    if (idx <= 0) return undefined;
    const prop = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (!prop || !value) return undefined;
    const normalized = prop.replace(/-/g, "_");
    if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(normalized)) return undefined;
    out.push(`style_${normalized}: "${escapeNovaString(value)}"`);
  }
  return { text: out.join(", "), count: out.length };
}

export class Tokenizer {
  private pos = 0;
  private readonly src: string;
  private readonly len: number;

  constructor(source: string) {
    this.src = source;
    this.len = source.length;
  }

  public tokenize(token?: CancellationToken): Token[] {
    // The Rust kernel path (NOVA_LANGUAGE_KERNEL=1): byte-parity proven by
    // tests/parity.test.ts. Skipped when a cancellation token exists - the
    // native path cannot check it mid-stream - and when off/unavailable
    // (kernel.ts falls back to null).
    if (token === undefined) {
      const viaKernel = tokenizeViaKernel(this.src);
      if (viaKernel) return viaKernel;
    }

    const tokens: Token[] = [];
    const src = this.src;
    const len = this.len;

    while (this.pos < len) {
      if (token?.isCancelled) {
        token.throwIfCancelled();
      }

      const code = src.charCodeAt(this.pos);

      // Whitespace: space (32), \t (9), \n (10), \r (13)
      if (code === 32 || code === 9 || code === 10 || code === 13) {
        this.pos++;
        continue;
      }

      // Single line comments: // (47, 47)
      if (code === 47 && src.charCodeAt(this.pos + 1) === 47) {
        this.pos += 2;
        while (this.pos < len && src.charCodeAt(this.pos) !== 10 && src.charCodeAt(this.pos) !== 13) {
          if ((this.pos & 0x1ff) === 0) token?.throwIfCancelled();
          this.pos++;
        }
        continue;
      }

      // Comparison / logical operators. Multi-character operators must be matched before
      // single characters so '==' does not tokenize as two '=' or '!=' as '!' '='.
      // Compare via char codes to avoid allocating a 2-char substring on every token.
      const nextCode = src.charCodeAt(this.pos + 1);
      if (
        (code === 61 && nextCode === 61) || // ==
        (code === 33 && nextCode === 61) || // !=
        (code === 62 && nextCode === 61) || // >=
        (code === 60 && nextCode === 61) || // <=
        (code === 38 && nextCode === 38) || // &&
        (code === 124 && nextCode === 124)   // ||
      ) {
        tokens.push({ type: "OPERATOR", value: src.substring(this.pos, this.pos + 2), start: this.pos, end: this.pos + 2 });
        this.pos += 2;
        continue;
      }
      if (code === 33 || code === 60 || code === 62) { // '!', '<', '>'
        tokens.push({ type: "OPERATOR", value: src.charAt(this.pos), start: this.pos, end: this.pos + 1 });
        this.pos++;
        continue;
      }

      // Delimiters
      if (code === 123) { // '{'
        tokens.push({ type: "LBRACE", value: "{", start: this.pos, end: ++this.pos });
        continue;
      }
      if (code === 125) { // '}'
        tokens.push({ type: "RBRACE", value: "}", start: this.pos, end: ++this.pos });
        continue;
      }
      if (code === 40) { // '('
        tokens.push({ type: "LPAREN", value: "(", start: this.pos, end: ++this.pos });
        continue;
      }
      if (code === 41) { // ')'
        tokens.push({ type: "RPAREN", value: ")", start: this.pos, end: ++this.pos });
        continue;
      }
      if (code === 58) { // ':'
        tokens.push({ type: "COLON", value: ":", start: this.pos, end: ++this.pos });
        continue;
      }
      if (code === 44) { // ','
        tokens.push({ type: "COMMA", value: ",", start: this.pos, end: ++this.pos });
        continue;
      }
      if (code === 61) { // '='
        tokens.push({ type: "EQUALS", value: "=", start: this.pos, end: ++this.pos });
        continue;
      }
      if (code === 46) { // '.' ? member access in expressions (e.g. user.role); numbers handle their own dot
        tokens.push({ type: "DOT", value: ".", start: this.pos, end: ++this.pos });
        continue;
      }

      // Strings: '"' (34) or "'" (39)
      if (code === 34 || code === 39) {
        const quoteCode = code;
        const start = this.pos++;
        const contentStart = this.pos;
        while (this.pos < len) {
          if (src.charCodeAt(this.pos) === 10 || src.charCodeAt(this.pos) === 13) break; // Unterminated across newline (CR or LF)
          if ((this.pos & 0x1ff) === 0) token?.throwIfCancelled();

          // Handle backslash escape: \" or \' or \\ or CRLF line continuation etc.
          if (src.charCodeAt(this.pos) === 92) {
            if (this.pos + 1 >= len) {
              this.pos = len;
              break;
            }
            if (
              src.charCodeAt(this.pos + 1) === 13 &&
              this.pos + 2 < len &&
              src.charCodeAt(this.pos + 2) === 10
            ) {
              this.pos += 3;
            } else {
              this.pos += 2;
            }
            continue;
          }

          if (src.charCodeAt(this.pos) === quoteCode) break;
          this.pos++;
        }
        const isTerminated = this.pos < len && src.charCodeAt(this.pos) === quoteCode;
        const val = src.substring(contentStart, this.pos);
        const quoteChar: QuoteChar = quoteCode === 34 ? "\"" : "'";
        if (isTerminated) {
          this.pos++; // closing quote
          tokens.push({ type: "STRING", value: val, start, end: this.pos, quote: quoteChar });
        } else {
          tokens.push({ type: "ERROR", value: val, start, end: this.pos, error: "UNTERMINATED_STRING", quote: quoteChar });
        }
        continue;
      }

      // Identifiers / Keywords: a-z, A-Z, _, or Unicode letter (incl. astral plane)
      const isAlphaOrUnicode =
        (code >= 97 && code <= 122) ||
        (code >= 65 && code <= 90) ||
        code === 95 ||
        (code >= 0x80 && /^\p{L}$/u.test(String.fromCodePoint(src.codePointAt(this.pos)!)));

      if (isAlphaOrUnicode) {
        const start = this.pos;
        const firstCp = src.codePointAt(this.pos)!;
        this.pos += firstCp > 0xffff ? 2 : 1;
        while (this.pos < len) {
          if ((this.pos & 0x1ff) === 0) token?.throwIfCancelled();
          const c = src.charCodeAt(this.pos);
          if (
            (c >= 97 && c <= 122) ||
            (c >= 65 && c <= 90) ||
            (c >= 48 && c <= 57) ||
            c === 95 ||
            c === 45 // '-'
          ) {
            this.pos++;
          } else if (c >= 0x80) {
            const cp = src.codePointAt(this.pos)!;
            if (/^[\p{L}\p{N}]$/u.test(String.fromCodePoint(cp))) {
              this.pos += cp > 0xffff ? 2 : 1;
            } else {
              break;
            }
          } else {
            break;
          }
        }
        const val = src.substring(start, this.pos);
        const isKeyword =
          val === "component" ||
          val === "render" ||
          val === "state" ||
          val === "style" ||
          val === "view" ||
          val === "text" ||
          val === "button" ||
          val === "image" ||
          val === "if" ||
          val === "else" ||
          val === "for" ||
          val === "in";

        tokens.push({
          type: isKeyword ? "KEYWORD" : "IDENTIFIER",
          value: val,
          start,
          end: this.pos,
        });
        continue;
      }

      // Numbers: 0-9 (48-57) or negative numbers -0-9
      const isDigit = code >= 48 && code <= 57;
      const isNegativeNumber =
        code === 45 &&
        this.pos + 1 < len &&
        ((src.charCodeAt(this.pos + 1) >= 48 && src.charCodeAt(this.pos + 1) <= 57) ||
          (src.charCodeAt(this.pos + 1) === 46 &&
            this.pos + 2 < len &&
            src.charCodeAt(this.pos + 2) >= 48 &&
            src.charCodeAt(this.pos + 2) <= 57));

      if (isDigit || isNegativeNumber) {
        const start = this.pos;
        if (code === 45) {
          this.pos++; // consume '-'
        }
        let hasDot = false;
        while (this.pos < len) {
          if ((this.pos & 0x1ff) === 0) token?.throwIfCancelled();
          const c = src.charCodeAt(this.pos);
          if (c >= 48 && c <= 57) {
            this.pos++;
          } else if (c === 46 && !hasDot) { // '.'
            hasDot = true;
            this.pos++;
          } else {
            break;
          }
        }
        tokens.push({ type: "NUMBER", value: src.substring(start, this.pos), start, end: this.pos });
        continue;
      }

      // Unknown character token error
      const unknownStart = this.pos++;
      tokens.push({
        type: "ERROR",
        value: src.charAt(unknownStart),
        start: unknownStart,
        end: this.pos,
        error: "UNEXPECTED_TOKEN",
      });
    }

    tokens.push({ type: "EOF", value: "", start: this.pos, end: this.pos });
    return tokens;
  }
}

/**
 * Result of an incremental tokenization pass (GAP-PERF-02).
 * `strategy` reports how much work was avoided:
 *  - `unchanged`  ? source identical, previous tokens returned verbatim
 *  - `incremental`? tokenizer ran only over the changed region; prefix/suffix tokens reused
 *  - `full`       ? fallback, whole source retokenized
 */
export interface IncrementalTokenizeResult {
  tokens: Token[];
  strategy: "unchanged" | "incremental" | "full";
  reusedPrefixTokens: number;
  reusedSuffixTokens: number;
  retokenizedChars: number;
}

/**
 * Region-incremental tokenization (GAP-PERF-02). Given the previous source and its
 * tokens, retokenizes only the span that actually changed and splices in the reused
 * prefix/suffix token runs (suffix offsets shifted by the edit delta). The result is
 * guaranteed to be identical to a cold `new Tokenizer(next).tokenize()`; if the token
 * boundaries cannot be aligned safely it falls back to a full retokenize.
 */
export function incrementalTokenize(
  previousSource: string,
  previousTokens: Token[],
  nextSource: string,
  cancellationToken?: CancellationToken
): IncrementalTokenizeResult {
  const full = (): IncrementalTokenizeResult => ({
    tokens: new Tokenizer(nextSource).tokenize(cancellationToken),
    strategy: "full",
    reusedPrefixTokens: 0,
    reusedSuffixTokens: 0,
    retokenizedChars: nextSource.length,
  });

  if (previousSource === nextSource) {
    return {
      tokens: previousTokens,
      strategy: "unchanged",
      reusedPrefixTokens: previousTokens.length,
      reusedSuffixTokens: 0,
      retokenizedChars: 0,
    };
  }

  const prevLen = previousSource.length;
  const nextLen = nextSource.length;
  if (
    previousTokens.length === 0 ||
    previousTokens[previousTokens.length - 1].type !== "EOF"
  ) {
    return full();
  }

  const lastIndex = previousTokens.length - 1; // EOF index

  // Longest common prefix length between the two sources.
  let prefix = 0;
  const maxPrefix = Math.min(prevLen, nextLen);
  while (prefix < maxPrefix && previousSource.charCodeAt(prefix) === nextSource.charCodeAt(prefix)) {
    prefix++;
  }

  // Find the first previous token that is not fully contained in the common prefix
  // (its end reaches at or past the divergence point). Nothing from that token onward
  // can be trusted, so it and everything after is retokenized.
  //
  // Only the identical prefix is reused, and the cut is placed at a token *start* whose
  // preceding characters are unchanged. Because the text before the cut is byte-identical
  // and the cut is preceded by a token boundary (hence not inside a string), an isolated
  // tokenization of `nextSource.slice(cut)` is guaranteed identical to tokenizing the
  // whole source from that offset. This keeps the splice correct even for unterminated
  // strings and `\`-newline continuations without needing to model string state.
  let splitIndex = lastIndex;
  for (let i = 0; i < lastIndex; i++) {
    if (previousTokens[i].end >= prefix) {
      splitIndex = i;
      break;
    }
  }
  const cut = splitIndex < lastIndex ? previousTokens[splitIndex].start : Math.min(prefix, nextLen);

  // The span between the last reused token and the cut was skipped as trivia by the
  // previous tokenizer. Whitespace is context-free, but a `//` comment's extent
  // depends on lookahead that may have changed at the divergence point, so a
  // non-whitespace trivia gap forces a full retokenize.
  const lastKeptEnd = splitIndex > 0 ? previousTokens[splitIndex - 1].end : 0;
  for (let i = lastKeptEnd; i < cut; i++) {
    const ch = nextSource.charCodeAt(i);
    if (ch !== 32 && ch !== 9 && ch !== 10 && ch !== 13) {
      return full();
    }
  }

  const prefixTokens = previousTokens.slice(0, splitIndex);
  // The cut must lie within the identical prefix; otherwise the first differing
  // characters would fall outside the retokenized tail (e.g. an insert into leading
  // trivia before the first token).
  if (cut === 0 || cut > prefix) {
    return full();
  }

  const tailTokens = new Tokenizer(nextSource.slice(cut)).tokenize(cancellationToken).map((t) => ({
    ...t,
    start: t.start + cut,
    end: t.end + cut,
  }));

  return {
    tokens: [...prefixTokens, ...tailTokens],
    strategy: "incremental",
    reusedPrefixTokens: prefixTokens.length,
    reusedSuffixTokens: 0,
    retokenizedChars: nextLen - cut,
  };
}

function createFingerprint(code: string, uri: string, semanticAnchor: string): string {
  const normUri = uri.replace(/\\/g, "/");
  return `fp:${code}:${normUri}:${semanticAnchor}`;
}

export interface ComponentProp {
  name: string;
  defaultValue?: string | number | boolean;
}

export interface ComponentState {
  name: string;
  initialValue: string | number | boolean;
  /**
   * The URL of a data source, when the state is declared as
   * `state x = load("/api/…")`. The runtime fetches it and keeps the state
   * as `{ loading, data, error }`.
   */
  load?: string;
}

export interface ParseResult {
  root?: ElementNode;
  diagnostics: Diagnostic[];
  componentName?: string;
  props?: ComponentProp[];
  state?: ComponentState[];
}

export class Parser {
  private tokens: Token[] = [];
  private current = 0;
  private uri: string;
  private version: number;
  private projectRevision: number;

  constructor(
    tokens: Token[],
    uri = "untitled.nv",
    version = 1,
    projectRevision = 1
  ) {
    this.tokens = tokens;
    this.uri = uri;
    this.version = version;
    this.projectRevision = projectRevision;
  }

  public parse(cancellationToken?: CancellationToken): ParseResult {
    const diagnostics: Diagnostic[] = [];

    // Scan for lexical errors first
    for (const tok of this.tokens) {
      if (tok.type === "ERROR") {
        if (tok.error === "UNTERMINATED_STRING") {
          const anchor = `str:${tok.value.slice(0, 16)}`;
          diagnostics.push({
            id: `diag-str-${tok.start}`,
            code: DiagnosticCodes.LANG_UNTERMINATED_STRING,
            severity: "error",
            impact: "blocking",
            recovery: "needs-user-action",
            origin: "nova-language",
            title: "Unterminated string literal",
            message: `String literal starting at offset ${tok.start} was not closed before line break or end of file.`,
            fingerprint: createFingerprint(DiagnosticCodes.LANG_UNTERMINATED_STRING, this.uri, anchor),
            projectRevision: this.projectRevision,
            documentVersion: this.version,
            primary: {
              uri: this.uri,
              start: tok.start,
              end: tok.end,
            },
            fixes: [
              {
                id: `fix-unterminated-${tok.start}`,
                title: `Insert closing ${tok.quote === "'" ? "single" : "double"} quote`,
                kind: "quickfix",
                risk: "safe",
                preferred: true,
                applicability: "exact",
                previewSummary: `Terminate the string literal with a closing ${tok.quote ?? "\""}.`,
                edits: [
                  {
                    uri: this.uri,
                    start: tok.end,
                    end: tok.end,
                    newText: tok.quote ?? "\"",
                    expectedDocumentVersion: this.version,
                  },
                ],
              },
            ],
          });
        } else {
          const anchor = `tok:${tok.value}`;
          diagnostics.push({
            id: `diag-tok-${tok.start}`,
            code: DiagnosticCodes.LANG_UNEXPECTED_TOKEN,
            severity: "error",
            impact: "blocking",
            recovery: "continue",
            origin: "nova-language",
            title: "Unexpected character or token",
            message: `Unexpected token '${tok.value}' encountered at offset ${tok.start}.`,
            fingerprint: createFingerprint(DiagnosticCodes.LANG_UNEXPECTED_TOKEN, this.uri, anchor),
            projectRevision: this.projectRevision,
            documentVersion: this.version,
            primary: {
              uri: this.uri,
              start: tok.start,
              end: tok.end,
            },
          });
        }
      }
    }

    let rootNode: ElementNode | undefined;
    let foundComponent = false;
    let foundRender = false;
    let componentName: string | undefined;
    // The bare entry only applies to a clean prefix: a file that already
    // misfired (`render { view {} }`) keeps its "Missing component declaration".
    let sawTopLevelError = false;
    const propsList: ComponentProp[] = [];
    const stateList: ComponentState[] = [];

    while (!this.isAtEnd()) {
      cancellationToken?.throwIfCancelled();

      const tok = this.peek();
      if (tok.type === "ERROR") {
        this.advance();
        continue;
      }
      if (tok.type === "KEYWORD" && tok.value === "component") {
        if (foundComponent) {
          diagnostics.push({
            id: `diag-extra-comp-${tok.start}`,
            code: DiagnosticCodes.LANG_UNEXPECTED_TOKEN,
            severity: "error",
            impact: "blocking",
            recovery: "needs-user-action",
            origin: "nova-language",
            title: "Multiple component declarations",
            message: "A Nova source file must contain exactly one component declaration.",
            fingerprint: createFingerprint(DiagnosticCodes.LANG_UNEXPECTED_TOKEN, this.uri, "extra-comp"),
            projectRevision: this.projectRevision,
            documentVersion: this.version,
            primary: { uri: this.uri, start: tok.start, end: tok.end },
          });
        }
        foundComponent = true;
        this.advance(); // consume component
        const nameTok = this.peek();
        if (nameTok.type === "IDENTIFIER") {
          componentName = nameTok.value;
          this.advance();
        } else if (nameTok.type === "ERROR") {
          this.advance();
        } else {
          diagnostics.push({
            id: `diag-comp-name-${this.peek().start}`,
            code: DiagnosticCodes.LANG_UNEXPECTED_TOKEN,
            severity: "error",
            impact: "blocking",
            recovery: "needs-user-action",
            origin: "nova-language",
            title: "Missing component name",
            message: "Expected an identifier for the component name.",
            fingerprint: createFingerprint(DiagnosticCodes.LANG_UNEXPECTED_TOKEN, this.uri, "missing-comp-name"),
            projectRevision: this.projectRevision,
            documentVersion: this.version,
            primary: { uri: this.uri, start: this.peek().start, end: this.peek().end },
          });
        }

        // Optional component props: component Name(prop1: "default", prop2: 0)
        if (this.peek().type === "LPAREN") {
          this.advance(); // consume '('
          while (!this.isAtEnd() && this.peek().type !== "RPAREN") {
            const pTok = this.peek();
            if (pTok.type === "IDENTIFIER") {
              const pName = pTok.value;
              this.advance();
              let defVal: string | number | boolean | undefined;
              if (this.peek().type === "COLON" || this.peek().type === "EQUALS") {
                this.advance();
                const valTok = this.peek();
                if (valTok.type === "STRING") {
                  defVal = unescapeNovaString(valTok.value);
                  this.advance();
                } else if (valTok.type === "NUMBER") {
                  const num = Number(valTok.value);
                  defVal = Number.isNaN(num) ? valTok.value : num;
                  this.advance();
                } else if (valTok.value === "true") {
                  defVal = true;
                  this.advance();
                } else if (valTok.value === "false") {
                  defVal = false;
                  this.advance();
                } else if (valTok.type === "IDENTIFIER") {
                  defVal = valTok.value;
                  this.advance();
                }
              }
              propsList.push({ name: pName, defaultValue: defVal });
            } else {
              this.advance();
            }
            if (this.peek().type === "COMMA") {
              this.advance();
            }
          }
          if (this.peek().type === "RPAREN") {
            this.advance();
          }
        }

        if (this.peek().type === "LBRACE") {
          this.advance();
          // parse body
          while (!this.isAtEnd() && this.peek().type !== "RBRACE") {
            cancellationToken?.throwIfCancelled();
            const bodyTok = this.peek();
            if (bodyTok.type === "ERROR") {
              this.advance();
              continue;
            }
            if (bodyTok.type === "KEYWORD" && bodyTok.value === "state") {
              this.advance(); // consume state
              const sTok = this.peek();
              if (sTok.type === "IDENTIFIER") {
                const sName = sTok.value;
                this.advance();
                let initialVal: string | number | boolean = "";
                let loadUrl: string | undefined;
                if (this.peek().type === "EQUALS" || this.peek().type === "COLON") {
                  this.advance();
                  // A data source: `state orders = load("/api/orders")`.
                  if (this.peek().type === "IDENTIFIER" && this.peek().value === "load") {
                    const callTok = this.peek();
                    this.advance();
                    if (this.peek().type !== "LPAREN") {
                      diagnostics.push({
                        id: `diag-state-load-lparen-${callTok.start}`,
                        code: DiagnosticCodes.LANG_MISSING_DELIMITER,
                        severity: "error",
                        impact: "blocking",
                        recovery: "continue",
                        origin: "nova-language",
                        title: "Missing opening parenthesis",
                        message: "Expected '(' after 'load'.",
                        fingerprint: createFingerprint(
                          DiagnosticCodes.LANG_MISSING_DELIMITER,
                          this.uri,
                          `state-load-lparen:${callTok.start}`
                        ),
                        projectRevision: this.projectRevision,
                        documentVersion: this.version,
                        primary: { uri: this.uri, start: callTok.start, end: callTok.end },
                      });
                    } else {
                      this.advance(); // consume '('
                      const urlTok = this.peek();
                      if (urlTok.type === "STRING") {
                        loadUrl = unescapeNovaString(urlTok.value);
                        this.advance();
                      } else {
                        diagnostics.push({
                          id: `diag-state-load-url-${callTok.start}`,
                          code: DiagnosticCodes.LANG_INVALID_PROPERTY_VALUE,
                          severity: "error",
                          impact: "blocking",
                          recovery: "continue",
                          origin: "nova-language",
                          title: "Invalid data source",
                          message: "A 'load' call needs a URL string, e.g. load(\"/api/orders\").",
                          fingerprint: createFingerprint(
                            DiagnosticCodes.LANG_INVALID_PROPERTY_VALUE,
                            this.uri,
                            `state-load-url:${callTok.start}`
                          ),
                          projectRevision: this.projectRevision,
                          documentVersion: this.version,
                          primary: { uri: this.uri, start: callTok.start, end: callTok.end },
                        });
                      }
                      if (this.peek().type === "RPAREN") this.advance();
                    }
                  } else {
                    const valTok = this.peek();
                    if (valTok.type === "STRING") {
                      initialVal = unescapeNovaString(valTok.value);
                      this.advance();
                    } else if (valTok.type === "NUMBER") {
                      const num = Number(valTok.value);
                      initialVal = Number.isNaN(num) ? valTok.value : num;
                      this.advance();
                    } else if (valTok.value === "true") {
                      initialVal = true;
                      this.advance();
                    } else if (valTok.value === "false") {
                      initialVal = false;
                      this.advance();
                    } else if (valTok.type === "IDENTIFIER") {
                      initialVal = valTok.value;
                      this.advance();
                    }
                  }
                }
                stateList.push(
                  loadUrl !== undefined
                    ? { name: sName, initialValue: "", load: loadUrl }
                    : { name: sName, initialValue: initialVal }
                );
              }
              continue;
            }
            if (bodyTok.type === "KEYWORD" && bodyTok.value === "render") {
              if (foundRender) {
                diagnostics.push({
                  id: `diag-extra-render-${bodyTok.start}`,
                  code: DiagnosticCodes.LANG_MALFORMED_BLOCK,
                  severity: "error",
                  impact: "blocking",
                  recovery: "needs-user-action",
                  origin: "nova-language",
                  title: "Multiple render blocks",
                  message: "Component must contain exactly one 'render { ... }' block.",
                  fingerprint: createFingerprint(DiagnosticCodes.LANG_MALFORMED_BLOCK, this.uri, `extra-render:${componentName || "comp"}`),
                  projectRevision: this.projectRevision,
                  documentVersion: this.version,
                  primary: { uri: this.uri, start: bodyTok.start, end: bodyTok.end },
                });
              }
              foundRender = true;
              this.advance();
              if (this.peek().type === "LBRACE") {
                this.advance();
                if (this.peek().type === "RBRACE") {
                  diagnostics.push({
                    id: `diag-empty-render-${this.peek().start}`,
                    code: DiagnosticCodes.LANG_MALFORMED_BLOCK,
                    severity: "error",
                    impact: "blocking",
                    recovery: "needs-user-action",
                    origin: "nova-language",
                    title: "Empty render block",
                    message: "Render block must contain a valid root element.",
                    fingerprint: createFingerprint(DiagnosticCodes.LANG_MALFORMED_BLOCK, this.uri, `empty-render:${componentName || "comp"}`),
                    projectRevision: this.projectRevision,
                    documentVersion: this.version,
                    primary: { uri: this.uri, start: this.peek().start, end: this.peek().end },
                  });
                  this.advance();
                } else if (this.peek().type === "ERROR") {
                  this.advance();
                } else if (isElementStartToken(this.peek())) {
                  rootNode = this.parseElement(diagnostics, cancellationToken);
                  if (this.peek().type === "RBRACE") {
                    this.advance();
                  } else {
                    diagnostics.push({
                      id: `diag-missing-rbrace-${this.peek().start}`,
                      code: DiagnosticCodes.LANG_MISSING_DELIMITER,
                      severity: "error",
                      impact: "blocking",
                      recovery: "needs-user-action",
                      origin: "nova-language",
                      title: "Missing closing brace",
                      message: "Expected '}' closing render block.",
                      fingerprint: createFingerprint(DiagnosticCodes.LANG_MISSING_DELIMITER, this.uri, `missing-render-rbrace:${componentName || "comp"}`),
                      projectRevision: this.projectRevision,
                      documentVersion: this.version,
                      primary: { uri: this.uri, start: this.peek().start, end: this.peek().end },
                    });
                  }
                } else if (this.peek().value === "if") {
                  rootNode = this.parseIfDirective(diagnostics, cancellationToken);
                  if (this.peek().type === "RBRACE") {
                    this.advance();
                  }
                } else if (this.peek().value === "for") {
                  rootNode = this.parseForDirective(diagnostics, cancellationToken);
                  if (this.peek().type === "RBRACE") {
                    this.advance();
                  }
                } else {
                  diagnostics.push({
                    id: `diag-invalid-root-${this.peek().start}`,
                    code: DiagnosticCodes.LANG_INVALID_NESTING,
                    severity: "error",
                    impact: "blocking",
                    recovery: "needs-user-action",
                    origin: "nova-language",
                    title: "Invalid root element",
                    message: `Expected root element tag (view, text, button, image) but found '${this.peek().value}'.`,
                    fingerprint: createFingerprint(DiagnosticCodes.LANG_INVALID_NESTING, this.uri, `invalid-root:${componentName || "comp"}`),
                    projectRevision: this.projectRevision,
                    documentVersion: this.version,
                    primary: { uri: this.uri, start: this.peek().start, end: this.peek().end },
                  });
                  this.advance();
                }
              } else {
                diagnostics.push({
                  id: `diag-missing-render-lbrace-${this.peek().start}`,
                  code: DiagnosticCodes.LANG_MISSING_DELIMITER,
                  severity: "error",
                  impact: "blocking",
                  recovery: "needs-user-action",
                  origin: "nova-language",
                  title: "Missing opening brace for render block",
                  message: "Expected '{' following render keyword.",
                  fingerprint: createFingerprint(DiagnosticCodes.LANG_MISSING_DELIMITER, this.uri, `missing-render-lbrace:${componentName || "comp"}`),
                  projectRevision: this.projectRevision,
                  documentVersion: this.version,
                  primary: { uri: this.uri, start: this.peek().start, end: this.peek().end },
                });
              }
            } else {
              diagnostics.push({
                id: `diag-unexpected-comp-body-${bodyTok.start}`,
                code: DiagnosticCodes.LANG_UNEXPECTED_TOKEN,
                severity: "error",
                impact: "blocking",
                recovery: "continue",
                origin: "nova-language",
                title: "Unexpected token in component body",
                message: `Unexpected token '${bodyTok.value}' inside component body. Expected 'render'.`,
                fingerprint: createFingerprint(DiagnosticCodes.LANG_UNEXPECTED_TOKEN, this.uri, `unexpected-comp-body:${componentName || "comp"}:${bodyTok.value}`),
                projectRevision: this.projectRevision,
                documentVersion: this.version,
                primary: { uri: this.uri, start: bodyTok.start, end: bodyTok.end },
              });
              this.advance();
            }
          }
          if (this.peek().type === "RBRACE") {
            this.advance();
          } else {
            diagnostics.push({
              id: `diag-missing-comp-rbrace-${this.peek().start}`,
              code: DiagnosticCodes.LANG_MISSING_DELIMITER,
              severity: "error",
              impact: "blocking",
              recovery: "needs-user-action",
              origin: "nova-language",
              title: "Missing closing brace for component",
              message: "Expected '}' closing component block.",
              fingerprint: createFingerprint(DiagnosticCodes.LANG_MISSING_DELIMITER, this.uri, `missing-comp-rbrace:${componentName || "comp"}`),
              projectRevision: this.projectRevision,
              documentVersion: this.version,
              primary: { uri: this.uri, start: this.peek().start, end: this.peek().end },
            });
          }
        }
      } else if (tok.type === "IDENTIFIER" && tok.value === "page") {
        if (foundComponent) {
          diagnostics.push({
            id: `diag-extra-comp-${tok.start}`,
            code: DiagnosticCodes.LANG_UNEXPECTED_TOKEN,
            severity: "error",
            impact: "blocking",
            recovery: "needs-user-action",
            origin: "nova-language",
            title: "Multiple component declarations",
            message: "A Nova source file must contain exactly one component or page declaration.",
            fingerprint: createFingerprint(DiagnosticCodes.LANG_UNEXPECTED_TOKEN, this.uri, "extra-comp"),
            projectRevision: this.projectRevision,
            documentVersion: this.version,
            primary: { uri: this.uri, start: tok.start, end: tok.end },
          });
        }
        foundComponent = true;
        componentName = "Page";
        // The page shorthand *is* the render block: it must not also trigger
        // the "Missing render block" diagnostic.
        foundRender = true;
        this.advance(); // consume 'page'
        if (this.peek().type === "LBRACE") {
          this.advance();
          if (this.peek().type === "RBRACE") {
            diagnostics.push({
              id: `diag-empty-page-${this.peek().start}`,
              code: DiagnosticCodes.LANG_MALFORMED_BLOCK,
              severity: "error",
              impact: "blocking",
              recovery: "needs-user-action",
              origin: "nova-language",
              title: "Empty page block",
              message: "Page block must contain a valid root element.",
              fingerprint: createFingerprint(DiagnosticCodes.LANG_MALFORMED_BLOCK, this.uri, "empty-page"),
              projectRevision: this.projectRevision,
              documentVersion: this.version,
              primary: { uri: this.uri, start: this.peek().start, end: this.peek().end },
            });
            this.advance();
          } else if (this.peek().type === "ERROR") {
            this.advance();
          } else if (isElementStartToken(this.peek())) {
            foundRender = true;
            rootNode = this.parseElement(diagnostics, cancellationToken);
            if (this.peek().type === "RBRACE") {
              this.advance();
            } else {
              diagnostics.push({
                id: `diag-missing-rbrace-${this.peek().start}`,
                code: DiagnosticCodes.LANG_MISSING_DELIMITER,
                severity: "error",
                impact: "blocking",
                recovery: "needs-user-action",
                origin: "nova-language",
                title: "Missing closing brace",
                message: "Expected '}' closing page block.",
                fingerprint: createFingerprint(DiagnosticCodes.LANG_MISSING_DELIMITER, this.uri, "missing-page-rbrace"),
                projectRevision: this.projectRevision,
                documentVersion: this.version,
                primary: { uri: this.uri, start: this.peek().start, end: this.peek().end },
              });
            }
          } else if (this.peek().value === "if") {
            foundRender = true;
            rootNode = this.parseIfDirective(diagnostics, cancellationToken);
            if (this.peek().type === "RBRACE") this.advance();
          } else if (this.peek().value === "for") {
            foundRender = true;
            rootNode = this.parseForDirective(diagnostics, cancellationToken);
            if (this.peek().type === "RBRACE") this.advance();
          } else {
            diagnostics.push({
              id: `diag-invalid-page-root-${this.peek().start}`,
              code: DiagnosticCodes.LANG_INVALID_NESTING,
              severity: "error",
              impact: "blocking",
              recovery: "needs-user-action",
              origin: "nova-language",
              title: "Invalid root element",
              message: `Expected root element in page block but found '${this.peek().value}'.`,
              fingerprint: createFingerprint(DiagnosticCodes.LANG_INVALID_NESTING, this.uri, "invalid-page-root"),
              projectRevision: this.projectRevision,
              documentVersion: this.version,
              primary: { uri: this.uri, start: this.peek().start, end: this.peek().end },
            });
            this.advance();
          }
        } else {
          diagnostics.push({
            id: `diag-missing-page-lbrace-${this.peek().start}`,
            code: DiagnosticCodes.LANG_MISSING_DELIMITER,
            severity: "error",
            impact: "blocking",
            recovery: "needs-user-action",
            origin: "nova-language",
            title: "Missing opening brace for page block",
            message: "Expected '{' following the 'page' keyword.",
            fingerprint: createFingerprint(DiagnosticCodes.LANG_MISSING_DELIMITER, this.uri, "missing-page-lbrace"),
            projectRevision: this.projectRevision,
            documentVersion: this.version,
            primary: { uri: this.uri, start: this.peek().start, end: this.peek().end },
          });
        }
      } else if (
        !foundComponent &&
        !sawTopLevelError &&
        (isElementStartToken(tok) || tok.value === "if" || tok.value === "for")
      ) {
        // GAP-LANG-02 extension: the bare entry. `index.nv` may hold the render
        // content itself — no `component` or `page` wrapper needed. One root
        // element (or if/for block) is the whole page; trailing tokens are
        // reported as the ordinary trailing-token error.
        foundComponent = true;
        foundRender = true;
        componentName = "Page";
        if (tok.value === "if") {
          rootNode = this.parseIfDirective(diagnostics, cancellationToken);
        } else if (tok.value === "for") {
          rootNode = this.parseForDirective(diagnostics, cancellationToken);
        } else {
          rootNode = this.parseElement(diagnostics, cancellationToken);
        }
      } else {
        sawTopLevelError = true;
        diagnostics.push({
          id: `diag-unexpected-top-level-${tok.start}`,
          code: DiagnosticCodes.LANG_UNEXPECTED_TOKEN,
          severity: "error",
          impact: "blocking",
          recovery: "continue",
          origin: "nova-language",
          title: "Unexpected top-level token",
          message: foundComponent
            ? `Unexpected trailing token '${tok.value}' after component declaration.`
            : `Unexpected top-level token '${tok.value}'. Expected 'component'.`,
          fingerprint: createFingerprint(DiagnosticCodes.LANG_UNEXPECTED_TOKEN, this.uri, `unexpected-top-level:${tok.value}`),
          projectRevision: this.projectRevision,
          documentVersion: this.version,
          primary: { uri: this.uri, start: tok.start, end: tok.end },
        });
        this.advance();
      }
    }

    if (!foundComponent) {
      diagnostics.push({
        id: "diag-no-comp",
        code: DiagnosticCodes.LANG_UNEXPECTED_TOKEN,
        severity: "error",
        impact: "blocking",
        recovery: "needs-user-action",
        origin: "nova-language",
        title: "Missing component declaration",
        message: "File must contain a top-level 'component <Name> { ... }' declaration.",
        fingerprint: createFingerprint(DiagnosticCodes.LANG_UNEXPECTED_TOKEN, this.uri, "missing-comp-decl"),
        projectRevision: this.projectRevision,
        documentVersion: this.version,
        primary: { uri: this.uri, start: 0, end: 0 },
      });
    } else if (!foundRender) {
      diagnostics.push({
        id: "diag-no-render",
        code: DiagnosticCodes.LANG_MALFORMED_BLOCK,
        severity: "error",
        impact: "blocking",
        recovery: "needs-user-action",
        origin: "nova-language",
        title: "Missing render block",
        message: "Component must define a 'render { ... }' block.",
        fingerprint: createFingerprint(DiagnosticCodes.LANG_MALFORMED_BLOCK, this.uri, `missing-render-block:${componentName || "comp"}`),
        projectRevision: this.projectRevision,
        documentVersion: this.version,
        primary: { uri: this.uri, start: 0, end: 0 },
      });
    }

    const seen = new Set<string>();
    const uniqueDiagnostics: Diagnostic[] = [];
    for (const d of diagnostics) {
      const key = `${d.code}:${d.primary?.start ?? -1}:${d.primary?.end ?? -1}`;
      if (!seen.has(key)) {
        seen.add(key);
        uniqueDiagnostics.push(d);
      }
    }

    return {
      root: rootNode,
      diagnostics: uniqueDiagnostics,
      componentName,
      props: propsList.length > 0 ? propsList : undefined,
      state: stateList.length > 0 ? stateList : undefined,
    };
  }

  private parseElement(
    diagnostics: Diagnostic[],
    cancellationToken?: CancellationToken,
    depth = 0
  ): ElementNode {
    // Guard against unbounded recursion: a pathologically nested document would
    // otherwise overflow the stack (an uncaught RangeError, which crashes the
    // CLI/LSP). The limit matches the serializer's, so anything the parser
    // accepts can also be printed.
    if (depth > MAX_PARSE_DEPTH) {
      diagnostics.push({
        id: `diag-max-depth-${this.peek().start}`,
        code: DiagnosticCodes.LANG_MALFORMED_BLOCK,
        severity: "error",
        impact: "blocking",
        recovery: "needs-user-action",
        origin: "nova-language",
        title: "Maximum nesting depth exceeded",
        message: `Element nesting exceeds the maximum depth of ${MAX_PARSE_DEPTH}.`,
        fingerprint: createFingerprint(
          DiagnosticCodes.LANG_MALFORMED_BLOCK,
          this.uri,
          `max-depth:${MAX_PARSE_DEPTH}`
        ),
        projectRevision: this.projectRevision,
        documentVersion: this.version,
        primary: { uri: this.uri, start: this.peek().start, end: this.peek().end },
      });
      // Consume the element's opening token and return a shallow placeholder so
      // the caller can continue without recursing further.
      const tok = this.advance();
      return {
        id: `${tok.value}-${tok.start}`,
        tag: tok.value || "view",
        attributes: {},
        styles: {},
        children: [],
      };
    }
    const tok = this.advance();
    // The alias maps to the canonical tag; the canonical machinery (positional
    // attributes, void checks, the catalog, the Studio) only sees it.
    const alias = TAG_ALIASES[tok.value];
    const tag = alias ?? tok.value;
    const node: ElementNode = {
      id: `${tag}-${tok.start}`,
      tag,
      attributes: {},
      styles: {},
      children: [],
    };
    // The heading aliases carry their level in the tag name; an author who
    // spells `h1(level: 2)` gets the duplicate-attribute diagnostic, which is
    // the honest outcome — the tag already fixed the level.
    if (alias === "heading" && tok.value !== "h2") {
      node.attributes.level = tok.value.charAt(1);
    }

    // Attribute parenthesis: (key: "value")
    if (this.peek().type === "LPAREN") {
      this.advance(); // consume '('
      while (!this.isAtEnd() && this.peek().type !== "RPAREN") {
        cancellationToken?.throwIfCancelled();
        if (this.peek().type === "ERROR") {
          this.advance();
          continue;
        }
        if (this.peek().type === "STRING") {
          const positionalAttr = POSITIONAL_CONTENT_ATTR[tag];
          const strTok = this.peek();
          if (positionalAttr && node.attributes[positionalAttr] === undefined) {
            this.advance();
            node.attributes[positionalAttr] = unescapeNovaString(strTok.value);
          } else if (positionalAttr) {
            diagnostics.push({
              id: `diag-dup-positional-${strTok.start}`,
              code: DiagnosticCodes.LANG_INVALID_PROPERTY_VALUE,
              severity: "error",
              impact: "blocking",
              recovery: "continue",
              origin: "nova-language",
              title: "Duplicate content attribute",
              message: `Element <${tag}> already declares '${positionalAttr}'; positional shorthand would duplicate it.`,
              fingerprint: createFingerprint(DiagnosticCodes.LANG_INVALID_PROPERTY_VALUE, this.uri, `dup-positional:${tag}`),
              projectRevision: this.projectRevision,
              documentVersion: this.version,
              primary: { uri: this.uri, start: strTok.start, end: strTok.end },
            });
            this.advance();
          } else {
            diagnostics.push({
              id: `diag-positional-${strTok.start}`,
              code: DiagnosticCodes.LANG_INVALID_PROPERTY_VALUE,
              severity: "error",
              impact: "blocking",
              recovery: "continue",
              origin: "nova-language",
              title: "Unsupported positional content shorthand",
              message: `Positional content shorthand is not supported on <${tag}>. Use an explicit attribute, e.g. ${tag}(content: "...").`,
              fingerprint: createFingerprint(DiagnosticCodes.LANG_INVALID_PROPERTY_VALUE, this.uri, `positional:${tag}`),
              projectRevision: this.projectRevision,
              documentVersion: this.version,
              primary: { uri: this.uri, start: strTok.start, end: strTok.end },
            });
            this.advance();
          }
          if (this.peek().type === "COMMA") this.advance();
          continue;
        }
        const keyTok = this.peek();
        if (keyTok.type !== "IDENTIFIER" && keyTok.type !== "KEYWORD") {
          diagnostics.push({
            id: `diag-attr-key-${keyTok.start}`,
            code: DiagnosticCodes.LANG_UNEXPECTED_TOKEN,
            severity: "error",
            impact: "blocking",
            recovery: "continue",
            origin: "nova-language",
            title: "Malformed attribute name",
            message: `Expected attribute identifier, found '${keyTok.value}'.`,
            fingerprint: createFingerprint(DiagnosticCodes.LANG_UNEXPECTED_TOKEN, this.uri, `attr-key:${tag}:${keyTok.value}`),
            projectRevision: this.projectRevision,
            documentVersion: this.version,
            primary: { uri: this.uri, start: keyTok.start, end: keyTok.end },
          });
          this.advance();
          continue;
        }
        this.advance(); // consume key

        // GAP-LANG-02: the attribute separator may be `=` (HTML-like) or `:`.
        if (this.peek().type !== "COLON" && this.peek().type !== "EQUALS") {
          diagnostics.push({
            id: `diag-attr-colon-${this.peek().start}`,
            code: DiagnosticCodes.LANG_MISSING_DELIMITER,
            severity: "error",
            impact: "blocking",
            recovery: "continue",
            origin: "nova-language",
            title: "Missing colon in attribute",
            message: `Expected ':' or '=' after attribute '${keyTok.value}'.`,
          fingerprint: createFingerprint(DiagnosticCodes.LANG_MISSING_DELIMITER, this.uri, `attr-colon:${tag}:${keyTok.value}`),
          projectRevision: this.projectRevision,
          documentVersion: this.version,
          primary: { uri: this.uri, start: this.peek().start, end: this.peek().end },
        });
          // Resynchronize to the next attribute delimiter without consuming ')' or '{', so a
          // missing colon cannot swallow the element's closing paren or its children block.
          while (
            !this.isAtEnd() &&
            this.peek().type !== "COMMA" &&
            this.peek().type !== "RPAREN" &&
            this.peek().type !== "LBRACE"
          ) {
            this.advance();
          }
          if (this.peek().type === "COMMA") this.advance();
          // A '{' here means the children block was reached without a closing ')';
          // leave the parenthesis open and exit the attribute loop so the body parses.
          if (this.peek().type === "LBRACE") break;
          continue;
        }
        this.advance(); // consume ':'

        if (this.peek().type === "ERROR") {
          this.advance();
          if (this.peek().type === "COMMA") this.advance();
          continue;
        }

        const valTok = this.peek();
        if (valTok.type !== "STRING" && valTok.type !== "NUMBER" && valTok.type !== "IDENTIFIER") {
          diagnostics.push({
            id: `diag-attr-val-${valTok.start}`,
            code: DiagnosticCodes.LANG_INVALID_PROPERTY_VALUE,
            severity: "error",
            impact: "blocking",
            recovery: "continue",
            origin: "nova-language",
            title: "Malformed attribute value",
            message: `Expected attribute value for '${keyTok.value}', found '${valTok.value}'.`,
            fingerprint: createFingerprint(DiagnosticCodes.LANG_INVALID_PROPERTY_VALUE, this.uri, `attr-val:${tag}:${keyTok.value}`),
            projectRevision: this.projectRevision,
            documentVersion: this.version,
            primary: { uri: this.uri, start: valTok.start, end: valTok.end },
          });
          this.advance();
        } else {
          // A value may be a dotted path expression (`item.name`, `scope.count`).
          // Without this, only the first identifier was consumed and the rest
          // was reported as garbage.
          let valueText = valTok.value;
          let valueEnd = valTok.end;
          if (valTok.type === "IDENTIFIER") {
            this.advance(); // consume the first identifier
            while (
              this.peek().type === "DOT" &&
              this.peekAt(1).type === "IDENTIFIER"
            ) {
              this.advance(); // '.'
              const part = this.advance(); // identifier
              valueText += `.${part.value}`;
              valueEnd = part.end;
            }
          } else {
            this.advance(); // consume value
          }

          // Check for duplicate attribute or style property
          const isStyle = keyTok.value.startsWith("style_") && keyTok.value.length > 6;
          const alreadyExists = isStyle
            ? node.styles[keyTok.value.slice(6)] !== undefined
            : node.attributes[keyTok.value] !== undefined;

          if (alreadyExists) {
            diagnostics.push({
              id: `diag-dup-attr-${keyTok.start}`,
              code: DiagnosticCodes.LANG_UNEXPECTED_TOKEN,
              severity: "error",
              impact: "blocking",
              recovery: "continue",
              origin: "nova-language",
              title: "Duplicate attribute",
              message: `Attribute '${keyTok.value}' was already declared on <${tag}>.`,
              fingerprint: createFingerprint(DiagnosticCodes.LANG_UNEXPECTED_TOKEN, this.uri, `dup-attr:${tag}:${keyTok.value}`),
              projectRevision: this.projectRevision,
              documentVersion: this.version,
              primary: { uri: this.uri, start: keyTok.start, end: keyTok.end },
            });
          }

          // Reject raw 'style' attribute in favor of validated styles representation
          if (keyTok.value === "style") {
            const styleFixes: CodeAction[] = [];
            const rawStyle = valTok.type === "STRING" ? unescapeNovaString(valTok.value) : "";
            const structured = parseRawStyleToProperties(rawStyle);
            if (structured && valTok.type === "STRING") {
              styleFixes.push({
                id: `fix-raw-style-${keyTok.start}`,
                title: "Convert to structured style properties",
                kind: "quickfix",
                risk: "review",
                preferred: true,
                applicability: "candidate",
                previewSummary: `Replace the raw style string with ${structured.count} structured style_* propert${structured.count === 1 ? "y" : "ies"}.`,
                edits: [
                  {
                    uri: this.uri,
                    start: keyTok.start,
                    end: valTok.end,
                    newText: structured.text,
                    expectedDocumentVersion: this.version,
                  },
                ],
              });
            }
            styleFixes.push({
              id: `help-raw-style-${keyTok.start}`,
              title: "Learn about structured styling",
              kind: "open-help",
              risk: "safe",
              applicability: "manual",
            });
            diagnostics.push({
              id: `diag-raw-style-${keyTok.start}`,
              code: DiagnosticCodes.LANG_INVALID_PROPERTY_VALUE,
              severity: "error",
              impact: "blocking",
              recovery: "needs-user-action",
              origin: "nova-language",
              title: "Raw style attribute rejected",
              message: "Direct 'style' string attribute is forbidden. Use structured styling properties.",
              fingerprint: createFingerprint(DiagnosticCodes.LANG_INVALID_PROPERTY_VALUE, this.uri, `raw-style:${tag}`),
              projectRevision: this.projectRevision,
              documentVersion: this.version,
              primary: { uri: this.uri, start: keyTok.start, end: valTok.end },
              fixes: styleFixes,
            });
          }

          let attrValue: string | number | boolean;
          if (valTok.type === "STRING") {
            attrValue = unescapeNovaString(valTok.value);
          } else if (valTok.type === "NUMBER") {
            const num = Number(valTok.value);
            attrValue = Number.isNaN(num) ? valTok.value : num;
          } else if (valueText === "true") {
            attrValue = true;
          } else if (valueText === "false") {
            attrValue = false;
          } else {
            // Identifiers (and dotted paths) are expressions, stored verbatim.
            attrValue = valueText;
          }
          void valueEnd;

          if (isStyle) {
            const styleProp = keyTok.value.slice(6);
            if (typeof attrValue === "boolean") {
              node.styles[styleProp] = String(attrValue);
            } else {
              node.styles[styleProp] = attrValue;
            }
          } else if (keyTok.value !== "style") {
            // Raw 'style' was already reported as forbidden above; do not store it in the AST.
            node.attributes[keyTok.value] = attrValue;
          }
        }

        if (this.peek().type === "COMMA") {
          this.advance();
        } else if (this.peek().type !== "RPAREN" && !this.isAtEnd()) {
          diagnostics.push({
            id: `diag-attr-comma-${this.peek().start}`,
            code: DiagnosticCodes.LANG_MISSING_DELIMITER,
            severity: "error",
            impact: "blocking",
            recovery: "continue",
            origin: "nova-language",
            title: "Missing comma delimiter",
            message: `Expected ',' or ')' after attribute '${keyTok.value}'.`,
            fingerprint: createFingerprint(DiagnosticCodes.LANG_MISSING_DELIMITER, this.uri, `attr-comma:${tag}:${keyTok.value}`),
            projectRevision: this.projectRevision,
            documentVersion: this.version,
            primary: { uri: this.uri, start: this.peek().start, end: this.peek().end },
          });
        }
      }

      if (this.peek().type === "RPAREN") {
        this.advance();
      } else {
        diagnostics.push({
          id: `diag-rparen-${this.peek().start}`,
          code: DiagnosticCodes.LANG_MISSING_DELIMITER,
          severity: "error",
          impact: "blocking",
          recovery: "continue",
          origin: "nova-language",
          title: "Missing closing parenthesis",
          message: `Expected ')' closing attributes on <${tag}>.`,
          fingerprint: createFingerprint(DiagnosticCodes.LANG_MISSING_DELIMITER, this.uri, `rparen:${tag}`),
          projectRevision: this.projectRevision,
          documentVersion: this.version,
          primary: { uri: this.uri, start: this.peek().start, end: this.peek().end },
        });
      }
    }

    // Positional content shorthand without parentheses: `text "Hello"` (GAP-LANG-02)
    if (this.peek().type === "STRING" && POSITIONAL_CONTENT_ATTR[tag] !== undefined) {
      const contentAttr = POSITIONAL_CONTENT_ATTR[tag];
      if (node.attributes[contentAttr] !== undefined) {
        // The shorthand must not silently overwrite an attribute that was
        // already declared (the in-parens form reports a duplicate).
        diagnostics.push({
          id: `diag-dup-positional-${this.peek().start}`,
          code: DiagnosticCodes.LANG_INVALID_PROPERTY_VALUE,
          severity: "error",
          impact: "blocking",
          recovery: "continue",
          origin: "nova-language",
          title: "Duplicate content attribute",
          message: `Element <${tag}> already declares '${contentAttr}'; positional shorthand would duplicate it.`,
          fingerprint: createFingerprint(
            DiagnosticCodes.LANG_INVALID_PROPERTY_VALUE,
            this.uri,
            `dup-positional:${tag}`
          ),
          projectRevision: this.projectRevision,
          documentVersion: this.version,
          primary: { uri: this.uri, start: this.peek().start, end: this.peek().end },
        });
      } else {
        const valTok = this.advance();
        node.attributes[contentAttr] = unescapeNovaString(valTok.value);
      }
    }

    // Children block: { ... }
    if (this.peek().type === "LBRACE") {
      const blockStart = this.peek().start;
      this.advance();
      while (!this.isAtEnd() && this.peek().type !== "RBRACE") {
        cancellationToken?.throwIfCancelled();
        const childTok = this.peek();
        if (childTok.type === "ERROR") {
          this.advance();
          continue;
        }
        if (isElementStartToken(childTok)) {
          const childNode = this.parseElement(diagnostics, cancellationToken, depth + 1);
          node.children.push(childNode);
        } else if (childTok.value === "if") {
          const ifNode = this.parseIfDirective(diagnostics, cancellationToken);
          if (ifNode) node.children.push(ifNode);
        } else if (childTok.value === "for") {
          const forNode = this.parseForDirective(diagnostics, cancellationToken);
          if (forNode) node.children.push(forNode);
        } else {
          diagnostics.push({
            id: `diag-unsupported-child-${childTok.start}`,
            code: DiagnosticCodes.LANG_INVALID_NESTING,
            severity: "error",
            impact: "blocking",
            recovery: "continue",
            origin: "nova-language",
            title: "Unsupported child element",
            message: `Element <${tag}> cannot contain unsupported element or token '${childTok.value}'.`,
            fingerprint: createFingerprint(DiagnosticCodes.LANG_INVALID_NESTING, this.uri, `unsupported-child:${tag}:${childTok.value}`),
            projectRevision: this.projectRevision,
            documentVersion: this.version,
            primary: { uri: this.uri, start: childTok.start, end: childTok.end },
          });
          this.advance();
        }
      }
      if (this.peek().type === "RBRACE") {
        this.advance();
      } else {
        diagnostics.push({
          id: `diag-elem-rbrace-${this.peek().start}`,
          code: DiagnosticCodes.LANG_MISSING_DELIMITER,
          severity: "error",
          impact: "blocking",
          recovery: "continue",
          origin: "nova-language",
          title: "Missing closing brace",
          message: `Expected '}' closing children block on <${tag}>.`,
          fingerprint: createFingerprint(DiagnosticCodes.LANG_MISSING_DELIMITER, this.uri, `elem-rbrace:${tag}`),
          projectRevision: this.projectRevision,
          documentVersion: this.version,
          primary: { uri: this.uri, start: this.peek().start, end: this.peek().end },
        });
      }
      // A void element (image, input) cannot have children; silently accepting
      // them would produce invalid HTML.
      if (node.children.length > 0 && isVoidElement(tag)) {
        diagnostics.push({
          id: `diag-void-children-${blockStart}`,
          code: DiagnosticCodes.LANG_INVALID_NESTING,
          severity: "error",
          impact: "blocking",
          recovery: "continue",
          origin: "nova-language",
          title: "Void element cannot have children",
          message: `Element <${tag}> is a void element and cannot contain children.`,
          fingerprint: createFingerprint(DiagnosticCodes.LANG_INVALID_NESTING, this.uri, `void-children:${tag}`),
          projectRevision: this.projectRevision,
          documentVersion: this.version,
          primary: { uri: this.uri, start: blockStart, end: blockStart },
        });
      }
    }

    return node;
  }

  private parseIfDirective(
    diagnostics: Diagnostic[],
    cancellationToken?: CancellationToken,
    depth = 0
  ): ElementNode | undefined {
    cancellationToken?.throwIfCancelled();
    const ifTok = this.advance(); // consume 'if'

    // Expect '('
    const hadLParen = this.peek().type === "LPAREN";
    if (!hadLParen) {
      diagnostics.push({
        id: `diag-if-missing-lparen-${this.peek().start}`,
        code: DiagnosticCodes.LANG_MISSING_DELIMITER,
        severity: "error",
        impact: "blocking",
        recovery: "continue",
        origin: "nova-language",
        title: "Missing opening parenthesis",
        message: "Expected '(' after 'if' keyword.",
        fingerprint: createFingerprint(DiagnosticCodes.LANG_MISSING_DELIMITER, this.uri, `if-lparen:${ifTok.start}`),
        projectRevision: this.projectRevision,
        documentVersion: this.version,
        primary: { uri: this.uri, start: this.peek().start, end: this.peek().end },
      });
    } else {
      this.advance(); // consume '('
    }

    // Collect condition tokens until the matching ')'. Only track parenthesis balance when the
    // opening '(' was actually present; otherwise the loop would consume the rest of the file.
    let parenDepth = hadLParen ? 1 : 0;
    const condParts: string[] = [];
    while (!this.isAtEnd() && parenDepth > 0) {
      cancellationToken?.throwIfCancelled();
      const t = this.peek();
      if (t.type === "LPAREN") {
        parenDepth++;
        condParts.push("(");
        this.advance();
      } else if (t.type === "RPAREN") {
        parenDepth--;
        if (parenDepth === 0) {
          this.advance(); // consume closing ')'
          break;
        } else {
          condParts.push(")");
          this.advance();
        }
      } else {
        condParts.push(this.conditionPart(t));
        this.advance();
      }
    }

    const condition = joinExpressionParts(condParts);
    const ifNode: ElementNode = {
      id: `if-${ifTok.start}`,
      tag: "if",
      attributes: { condition },
      styles: {},
      children: [],
    };

    // Expect '{'
    if (this.peek().type !== "LBRACE") {
      diagnostics.push({
        id: `diag-if-missing-lbrace-${this.peek().start}`,
        code: DiagnosticCodes.LANG_MISSING_DELIMITER,
        severity: "error",
        impact: "blocking",
        recovery: "continue",
        origin: "nova-language",
        title: "Missing opening brace",
        message: "Expected '{' starting 'if' block body.",
        fingerprint: createFingerprint(DiagnosticCodes.LANG_MISSING_DELIMITER, this.uri, `if-lbrace:${ifTok.start}`),
        projectRevision: this.projectRevision,
        documentVersion: this.version,
        primary: { uri: this.uri, start: this.peek().start, end: this.peek().end },
      });
      return ifNode;
    }

    this.advance(); // consume '{'
    while (!this.isAtEnd() && this.peek().type !== "RBRACE") {
      cancellationToken?.throwIfCancelled();
      const childTok = this.peek();
      if (childTok.type === "ERROR") {
        this.advance();
        continue;
      }
      if (isElementStartToken(childTok)) {
        const childNode = this.parseElement(diagnostics, cancellationToken, depth + 1);
        ifNode.children.push(childNode);
      } else if (childTok.value === "if") {
        const childIf = this.parseIfDirective(diagnostics, cancellationToken);
        if (childIf) ifNode.children.push(childIf);
      } else if (childTok.value === "for") {
        const childFor = this.parseForDirective(diagnostics, cancellationToken);
        if (childFor) ifNode.children.push(childFor);
      } else {
        diagnostics.push({
          id: `diag-unsupported-child-${childTok.start}`,
          code: DiagnosticCodes.LANG_INVALID_NESTING,
          severity: "error",
          impact: "blocking",
          recovery: "continue",
          origin: "nova-language",
          title: "Unsupported child in if block",
          message: `If block cannot contain unsupported token '${childTok.value}'.`,
          fingerprint: createFingerprint(DiagnosticCodes.LANG_INVALID_NESTING, this.uri, `if-child:${childTok.value}`),
          projectRevision: this.projectRevision,
          documentVersion: this.version,
          primary: { uri: this.uri, start: childTok.start, end: childTok.end },
        });
        this.advance();
      }
    }

    if (this.peek().type === "RBRACE") {
      this.advance(); // consume '}'
    }

    // Optional else branch: 'else'
    if (!this.isAtEnd() && this.peek().value === "else") {
      const elseTok = this.advance(); // consume 'else'
      if (!this.isAtEnd() && this.peek().value === "if") {
        // 'else if'
        const elseIfNode = this.parseIfDirective(diagnostics, cancellationToken);
        if (elseIfNode) {
          const elseNode: ElementNode = {
            id: `else-${elseTok.start}`,
            tag: "else",
            attributes: {},
            styles: {},
            children: [elseIfNode],
          };
          ifNode.children.push(elseNode);
        }
      } else if (this.peek().type === "LBRACE") {
        this.advance(); // consume '{'
        const elseNode: ElementNode = {
          id: `else-${elseTok.start}`,
          tag: "else",
          attributes: {},
          styles: {},
          children: [],
        };
        while (!this.isAtEnd() && this.peek().type !== "RBRACE") {
          cancellationToken?.throwIfCancelled();
          const childTok = this.peek();
          if (childTok.type === "ERROR") {
            this.advance();
            continue;
          }
          if (isElementStartToken(childTok)) {
            const childNode = this.parseElement(diagnostics, cancellationToken, depth + 1);
            elseNode.children.push(childNode);
          } else if (childTok.value === "if") {
            const childIf = this.parseIfDirective(diagnostics, cancellationToken);
            if (childIf) elseNode.children.push(childIf);
          } else if (childTok.value === "for") {
            const childFor = this.parseForDirective(diagnostics, cancellationToken);
            if (childFor) elseNode.children.push(childFor);
          } else {
            this.advance();
          }
        }
        if (this.peek().type === "RBRACE") {
          this.advance();
        }
        ifNode.children.push(elseNode);
      }
    }

    return ifNode;
  }

  private parseForDirective(
    diagnostics: Diagnostic[],
    cancellationToken?: CancellationToken,
    depth = 0
  ): ElementNode | undefined {
    cancellationToken?.throwIfCancelled();
    const forTok = this.advance(); // consume 'for'

    // Expect '('
    const hadLParen = this.peek().type === "LPAREN";
    if (!hadLParen) {
      diagnostics.push({
        id: `diag-for-missing-lparen-${this.peek().start}`,
        code: DiagnosticCodes.LANG_MISSING_DELIMITER,
        severity: "error",
        impact: "blocking",
        recovery: "continue",
        origin: "nova-language",
        title: "Missing opening parenthesis",
        message: "Expected '(' after 'for' keyword.",
        fingerprint: createFingerprint(DiagnosticCodes.LANG_MISSING_DELIMITER, this.uri, `for-lparen:${forTok.start}`),
        projectRevision: this.projectRevision,
        documentVersion: this.version,
        primary: { uri: this.uri, start: this.peek().start, end: this.peek().end },
      });
    } else {
      this.advance();
    }

    // Collect loop variable(s) until 'in' keyword
    const loopVars: string[] = [];
    while (!this.isAtEnd() && this.peek().value !== "in" && this.peek().type !== "RPAREN") {
      if (this.peek().type !== "COMMA") {
        loopVars.push(this.peek().value);
      }
      this.advance();
    }

    const eachVar = loopVars.join(" ").trim() || "item";

    // Expect 'in'
    if (this.peek().value === "in") {
      this.advance(); // consume 'in'
    } else {
      diagnostics.push({
        id: `diag-for-missing-in-${this.peek().start}`,
        code: DiagnosticCodes.LANG_MISSING_DELIMITER,
        severity: "error",
        impact: "blocking",
        recovery: "continue",
        origin: "nova-language",
        title: "Missing 'in' keyword",
        message: "Expected 'in' keyword in for loop (for (item in items)).",
        fingerprint: createFingerprint(DiagnosticCodes.LANG_MISSING_DELIMITER, this.uri, `for-in:${forTok.start}`),
        projectRevision: this.projectRevision,
        documentVersion: this.version,
        primary: { uri: this.uri, start: this.peek().start, end: this.peek().end },
      });
    }

    // Collect the collection expression until the matching ')', tracking nested parentheses so
    // that `for (item in fn(a, b))` does not terminate early at the inner ')'. A top-level
    // comma after the collection starts a loop option: `for (item in items, virtual: "40")`.
    const sections: string[][] = [[]];
    let inDepth = hadLParen ? 1 : 0;
    while (!this.isAtEnd() && inDepth > 0) {
      const t = this.peek();
      if (t.type === "LPAREN") {
        inDepth++;
        sections[sections.length - 1].push("(");
        this.advance();
      } else if (t.type === "RPAREN") {
        inDepth--;
        if (inDepth === 0) {
          this.advance(); // consume matching ')'
          break;
        }
        sections[sections.length - 1].push(")");
        this.advance();
      } else if (t.type === "COMMA" && inDepth === 1) {
        sections.push([]);
        this.advance();
      } else {
        sections[sections.length - 1].push(this.conditionPart(t));
        this.advance();
      }
    }

    const optionValues: Record<string, string> = {};
    const collectionParts = sections[0];
    for (let sectionIndex = 1; sectionIndex < sections.length; sectionIndex++) {
      const optionText = sections[sectionIndex].join(" ").trim();
      const optionMatch = /^([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(.+)$/.exec(optionText);
      // Only the known loop options are options. Anything else stays part of
      // the collection expression, so `for (x in a, b)` keeps working.
      if (!optionMatch || !(NOVA_FOR_OPTIONS as readonly string[]).includes(optionMatch[1])) {
        collectionParts.push(",", optionText);
        continue;
      }
      let value = optionMatch[2].trim();
      if (value.length >= 2 && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))) {
        value = value.slice(1, -1);
      }
      optionValues[optionMatch[1]] = value;
    }
    const inExpr = joinExpressionParts(collectionParts);

    const forNode: ElementNode = {
      id: `for-${forTok.start}`,
      tag: "for",
      attributes: { each: eachVar, in: inExpr, ...optionValues },
      styles: {},
      children: [],
    };

    // Expect '{'
    if (this.peek().type !== "LBRACE") {
      diagnostics.push({
        id: `diag-for-missing-lbrace-${this.peek().start}`,
        code: DiagnosticCodes.LANG_MISSING_DELIMITER,
        severity: "error",
        impact: "blocking",
        recovery: "continue",
        origin: "nova-language",
        title: "Missing opening brace",
        message: "Expected '{' starting 'for' block body.",
        fingerprint: createFingerprint(DiagnosticCodes.LANG_MISSING_DELIMITER, this.uri, `for-lbrace:${forTok.start}`),
        projectRevision: this.projectRevision,
        documentVersion: this.version,
        primary: { uri: this.uri, start: this.peek().start, end: this.peek().end },
      });
      return forNode;
    }

    this.advance(); // consume '{'
    while (!this.isAtEnd() && this.peek().type !== "RBRACE") {
      cancellationToken?.throwIfCancelled();
      const childTok = this.peek();
      if (childTok.type === "ERROR") {
        this.advance();
        continue;
      }
      if (isElementStartToken(childTok)) {
        const childNode = this.parseElement(diagnostics, cancellationToken, depth + 1);
        forNode.children.push(childNode);
      } else if (childTok.value === "if") {
        const childIf = this.parseIfDirective(diagnostics, cancellationToken);
        if (childIf) forNode.children.push(childIf);
      } else if (childTok.value === "for") {
        const childFor = this.parseForDirective(diagnostics, cancellationToken);
        if (childFor) forNode.children.push(childFor);
      } else {
        diagnostics.push({
          id: `diag-unsupported-child-${childTok.start}`,
          code: DiagnosticCodes.LANG_INVALID_NESTING,
          severity: "error",
          impact: "blocking",
          recovery: "continue",
          origin: "nova-language",
          title: "Unsupported child in for block",
          message: `For block cannot contain unsupported token '${childTok.value}'.`,
          fingerprint: createFingerprint(DiagnosticCodes.LANG_INVALID_NESTING, this.uri, `for-child:${childTok.value}`),
          projectRevision: this.projectRevision,
          documentVersion: this.version,
          primary: { uri: this.uri, start: childTok.start, end: childTok.end },
        });
        this.advance();
      }
    }

    if (this.peek().type === "RBRACE") {
      this.advance();
    }

    return forNode;
  }

  /**
   * Renders a single token as a condition/expression fragment. String tokens lose their
   * delimiters in the token stream, so they are re-quoted (and unescaped then re-escaped)
   * to keep string literals intact for the evaluator.
   */
  private conditionPart(t: Token): string {
    if (t.type === "STRING") {
      return `"${escapeNovaString(unescapeNovaString(t.value))}"`;
    }
    return t.value;
  }

  private peek(): Token {
    return this.tokens[this.current] || EOF_TOKEN;
  }

  /** Look ahead `offset` tokens without consuming anything. */
  private peekAt(offset: number): Token {
    return this.tokens[this.current + offset] || EOF_TOKEN;
  }

  private advance(): Token {
    if (!this.isAtEnd()) this.current++;
    return this.tokens[this.current - 1] || EOF_TOKEN;
  }

  private isAtEnd(): boolean {
    return this.current >= this.tokens.length || this.tokens[this.current].type === "EOF";
  }
}

export function unescapeNovaString(val: string): string {
  // Fast path: the overwhelming majority of string literals contain no backslash.
  if (val.indexOf("\\") === -1) return val;
  return val.replace(/\\(\r\n|[\s\S])/g, (_match, p1) => {
    switch (p1) {
      case "\r\n":
      case "\n":
      case "\r":
        return ""; // line continuation
      case '"':
        return '"';
      case "'":
        return "'";
      case "\\":
        return "\\";
      case "n":
        return "\n";
      case "r":
        return "\r";
      case "t":
        return "\t";
      case "b":
        return "\b";
      case "f":
        return "\f";
      case "v":
        return "\v";
      case "0":
        return "\0";
      default:
        // Unknown escape: keep the backslash so the value round-trips
        // losslessly (e.g. a Windows path "C:\Users" must not become
        // "C:Users").
        return "\\" + p1;
    }
  });
}

export function escapeNovaString(val: string): string {
  return String(val)
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\r")
    .replace(/\t/g, "\\t")
    .replace(/\u0008/g, "\\b")
    .replace(/\f/g, "\\f")
    .replace(/\v/g, "\\v")
    .replace(/\0/g, "\\0");
}

/**
 * Serializes an ElementNode tree back into canonical Nova declarative syntax.
 */
export const MAX_SERIALIZE_DEPTH = 512;

/**
 * Maximum element nesting depth the parser accepts. Matching the serializer's limit
 * keeps the two consistent: anything the parser accepts can also be printed, and a
 * pathologically nested document is reported instead of overflowing the stack.
 */
export const MAX_PARSE_DEPTH = 512;

export function printNovaElement(node: ElementNode, indent = 2, depth = 0): string {
  const out: string[] = [];
  collectNovaElement(node, indent, depth, out);
  return out.join("\n");
}

function collectNovaElement(node: ElementNode, indent: number, depth: number, out: string[]): void {
  const spaces = " ".repeat(indent);
  const rawTag = node.tag || (node as any).type || "view";

  // Guard against unbounded recursion (deep or cyclic trees) that would overflow the stack.
  if (depth > MAX_SERIALIZE_DEPTH) {
    out.push(`${spaces}// [nova] serialization depth limit (${MAX_SERIALIZE_DEPTH}) exceeded at <${rawTag}>`);
    return;
  }

  if (rawTag === "if") {
    const cond = node.attributes?.condition || "true";
    const thenChildren = (node.children || []).filter((c) => typeof c === "string" || c.tag !== "else");
    const elseChild = (node.children || []).find((c) => typeof c !== "string" && c.tag === "else") as ElementNode | undefined;

    out.push(`${spaces}if (${cond}) {`);
    for (const child of thenChildren) {
      if (typeof child === "string") {
        out.push(`${" ".repeat(indent + 2)}text(content: "${escapeNovaString(child)}")`);
      } else {
        collectNovaElement(child, indent + 2, depth + 1, out);
      }
    }
    if (elseChild) {
      out.push(`${spaces}} else {`);
      for (const child of elseChild.children || []) {
        if (typeof child === "string") {
          out.push(`${" ".repeat(indent + 2)}text(content: "${escapeNovaString(child)}")`);
        } else {
          collectNovaElement(child, indent + 2, depth + 1, out);
        }
      }
    }
    out.push(`${spaces}}`);
    return;
  }

  if (rawTag === "for") {
    const each = node.attributes?.each || "item";
    const inVal = node.attributes?.in || "items";
    const options: string[] = [];
    for (const key of NOVA_FOR_OPTIONS) {
      const value = node.attributes?.[key];
      if (value !== undefined && value !== null && String(value) !== "") {
        options.push(`, ${key}: "${escapeNovaString(String(value))}"`);
      }
    }
    out.push(`${spaces}for (${each} in ${inVal}${options.join("")}) {`);
    for (const child of node.children || []) {
      if (typeof child === "string") {
        out.push(`${" ".repeat(indent + 2)}text(content: "${escapeNovaString(child)}")`);
      } else {
        collectNovaElement(child, indent + 2, depth + 1, out);
      }
    }
    out.push(`${spaces}}`);
    return;
  }

  if (rawTag === "else") {
    out.push(`${spaces}else {`);
    for (const child of node.children || []) {
      if (typeof child === "string") {
        out.push(`${" ".repeat(indent + 2)}text(content: "${escapeNovaString(child)}")`);
      } else {
        collectNovaElement(child, indent + 2, depth + 1, out);
      }
    }
    out.push(`${spaces}}`);
    return;
  }

  const isBuiltIn = NOVA_ELEMENT_TAGS.has(rawTag.toLowerCase());
  const tag = isBuiltIn ? rawTag.toLowerCase() : rawTag;
  const isLeaf = tag === "text" || isVoidElement(tag);

  const attrPairs: string[] = [];
  for (const [k, v] of Object.entries(node.attributes || {})) {
    if (k === "style") continue;
    if (typeof v === "string") {
      attrPairs.push(`${k}: "${escapeNovaString(v)}"`);
    } else {
      attrPairs.push(`${k}: ${v}`);
    }
  }

  for (const [k, v] of Object.entries(node.styles || {})) {
    // An empty style value means "unset" (e.g. a cleared breakpoint override); omit it so
    // the property disappears from source rather than persisting as `style_x: ""`.
    if (typeof v === "string" && v === "") continue;
    if (typeof v === "string") {
      attrPairs.push(`style_${k}: "${escapeNovaString(v)}"`);
    } else {
      attrPairs.push(`style_${k}: ${v}`);
    }
  }

  const attrStr = attrPairs.length > 0 ? `(${attrPairs.join(", ")})` : "";

  if (node.children && node.children.length > 0) {
    out.push(`${spaces}${tag}${attrStr} {`);
    for (const child of node.children) {
      if (typeof child === "string") {
        out.push(`${" ".repeat(indent + 2)}text(content: "${escapeNovaString(child)}")`);
      } else {
        collectNovaElement(child, indent + 2, depth + 1, out);
      }
    }
    out.push(`${spaces}}`);
    return;
  } else if (!isLeaf) {
    out.push(`${spaces}${tag}${attrStr} {}`);
    return;
  } else {
    out.push(`${spaces}${tag}${attrStr}`);
    return;
  }
}

/**
 * Serializes a complete component declaration and its root element into a .nv file string.
 */
export function printNovaComponent(
  componentName: string,
  root: ElementNode,
  optionsOrProps?: {
    props?: ComponentProp[];
    state?: ComponentState[];
  } | ComponentProp[],
  maybeState?: ComponentState[]
): string {
  let propsList: ComponentProp[] | undefined;
  let stateList: ComponentState[] | undefined;

  if (Array.isArray(optionsOrProps)) {
    propsList = optionsOrProps;
    stateList = maybeState;
  } else if (optionsOrProps && typeof optionsOrProps === "object") {
    propsList = optionsOrProps.props;
    stateList = optionsOrProps.state;
  } else {
    // optionsOrProps omitted: the 4th positional argument (state) must still apply.
    stateList = maybeState;
  }

  let propStr = "";
  if (propsList && propsList.length > 0) {
    const parts = propsList.map((p) => {
      if (p.defaultValue !== undefined) {
        const valStr = typeof p.defaultValue === "string" ? `"${escapeNovaString(p.defaultValue)}"` : String(p.defaultValue);
        return `${p.name}: ${valStr}`;
      }
      return p.name;
    });
    propStr = `(${parts.join(", ")})`;
  }

  const lines = [
    `// Nova Component`,
    `component ${componentName}${propStr} {`,
  ];

  if (stateList && stateList.length > 0) {
    for (const s of stateList) {
      const valStr = typeof s.initialValue === "string" ? `"${escapeNovaString(s.initialValue)}"` : String(s.initialValue);
      lines.push(`  state ${s.name} = ${valStr}`);
    }
  }

  lines.push(`  render {`);
  lines.push(printNovaElement(root, 4));
  lines.push(`  }`);
  lines.push(`}`);
  lines.push(``);
  return lines.join("\n");
}

