/**
 * @nova/testing — Testing Library-style component harness.
 *
 * Minimal, deterministic ElementNode -> HTML renderer used to exercise SDK
 * components without the full WebCompiler pipeline. No DOM, no expressions:
 * `{prop}` occurrences in text children and attribute values are substituted
 * from a props map, and slot outlets (`data-nova-slot`) are filled from
 * provided slot content before rendering.
 */

import { NOVA_ELEMENT_CATALOG } from "@nova/language";
import {
  createComponentRegistry,
  validateInstantiation,
} from "@nova/project-model";
import type {
  ComponentDefinition,
  ComponentResolution,
  ElementNode,
} from "@nova/project-model";

const MAX_RENDER_DEPTH = 8;

/** Thrown by the harness when a render cannot be performed. */
export class HarnessError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HarnessError";
  }
}

export type SlotContent = ElementNode | ElementNode[];

export interface RenderOptions {
  props?: Record<string, string | number | boolean>;
  slots?: { [slotName: string]: SlotContent };
}

export interface RenderResult {
  html: string;
  /** Text nodes of the resolved tree, tags stripped, joined with spaces. */
  text: string;
  count: (predicate: (el: unknown) => boolean) => number;
  dump: () => string;
}

export interface ComponentHarness {
  render(name: string, options?: RenderOptions): RenderResult;
  /** Names of the registered components. */
  list(): string[];
}

type Scope = Record<string, string | number | boolean>;
type SlotMap = Record<string, Array<ElementNode | string>>;

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function interpolate(template: string, scope: Scope): string {
  if (!template.includes("{")) return template;
  let out = template;
  for (const match of template.match(/\{[A-Za-z_][A-Za-z0-9_]*\}/g) ?? []) {
    const name = match.slice(1, -1);
    if (name in scope) out = out.split(match).join(String(scope[name]));
  }
  return out;
}

function isElementNode(value: unknown): value is ElementNode {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as ElementNode).tag === "string" &&
    Array.isArray((value as ElementNode).children)
  );
}

function normalizeSlots(
  slots?: Record<string, Array<ElementNode | string> | SlotContent>
): SlotMap {
  const map: SlotMap = {};
  for (const [name, content] of Object.entries(slots ?? {})) {
    map[name] = Array.isArray(content) ? [...content] : [content];
  }
  return map;
}

/** Depth-first list of every element in the tree. */
function collectElements(root: ElementNode): ElementNode[] {
  const out: ElementNode[] = [];
  const stack: Array<ElementNode | string> = [root];
  while (stack.length > 0) {
    const node = stack.pop() as ElementNode | string;
    if (typeof node === "string") continue;
    out.push(node);
    for (let i = node.children.length - 1; i >= 0; i--) stack.push(node.children[i]);
  }
  return out;
}

/** Strip tags: text nodes of the rendered HTML, joined with spaces. */
function stripTags(html: string): string {
  return html
    .replace(/<[^>]*>/g, "\x00")
    .split("\x00")
    .map((chunk) => chunk.replace(/\s+/g, " ").trim())
    .filter((chunk) => chunk.length > 0)
    .join(" ");
}

/**
 * Replace every `data-nova-slot` outlet with the content of the matching
 * slot. Returns a fresh tree; nodes that already carry slot content are
 * cloned. Unfilled outlets keep their fallback children (usually none).
 */
function applySlots(node: ElementNode | string, slots: SlotMap): ElementNode | string {
  if (typeof node === "string") return node;
  const outletName = node.attributes["data-nova-slot"];
  let attributes = node.attributes;
  let children = node.children;
  let styles = node.styles;
  if (typeof outletName === "string") {
    const { "data-nova-slot": _drop, ...rest } = node.attributes;
    attributes = rest;
    styles = { ...node.styles };
    const content = slots[outletName] ?? [];
    children = content.map((child) => {
      const clone = applySlots(child, {});
      return clone;
    });
  }
  return {
    id: node.id,
    tag: node.tag,
    attributes,
    styles,
    children: children.map((child) => applySlots(child, slots)),
  };
}

function renderNode(
  node: ElementNode | string,
  scope: Scope,
  depth: number,
  registry: Map<string, ComponentDefinition>
): string {
  if (typeof node === "string") return escapeHtml(interpolate(node, scope));
  if (depth > MAX_RENDER_DEPTH) {
    throw new HarnessError(
      `Component nesting too deep (> ${MAX_RENDER_DEPTH}) while rendering '${node.tag}'`
    );
  }

  // Custom (capitalized) component: resolve through the registry.
  if (/^[A-Z]/.test(node.tag)) {
    const definition = registry.get(node.tag);
    if (!definition) {
      throw new HarnessError(`Component '${node.tag}' is not registered`);
    }
    const attrs: Record<string, string | number | boolean> = {};
    for (const [key, value] of Object.entries(node.attributes)) {
      if (key === "data-nova-slot") continue;
      attrs[key] = value;
    }
    const validation = validateInstantiation(definition, attrs);
    if (!validation.valid) {
      const first = validation.diagnostics.find((d) => d.severity === "error");
      throw new HarnessError(
        `Invalid instantiation of component '${node.tag}': ${first?.message ?? "validation failed"}`
      );
    }
    const instantiationChildren = node.children.filter(isElementNode) as ElementNode[];
    const resolution: ComponentResolution = definition.resolve({
      attributes: attrs,
      children: instantiationChildren,
    }) ?? { root: definition.toElementNode() };
    const mergedScope: Scope = { ...resolution.props, ...attrs };
    const root = applySlots(
      resolution.root,
      normalizeSlots({ ...resolution.slots, ...(instantiationChildren.length > 0 ? { default: instantiationChildren } : {}) })
    );
    return renderNode(root, mergedScope, depth, registry);
  }

  // Built-in catalog element; unknown tags fall back to a div like the engine.
  const spec = NOVA_ELEMENT_CATALOG[node.tag];
  const htmlTag = spec ? spec.html : "div";
  const voidElement = spec ? spec.void : false;

  const attrs: string[] = [];
  const fallbackAttr = spec === undefined ? `data-nova-component="${escapeHtml(node.tag)}"` : null;
  if (fallbackAttr !== null) attrs.push(fallbackAttr);
  for (const [key, rawValue] of Object.entries(node.attributes)) {
    if (key === "data-nova-slot" || key === "content" || key === "label") continue;
    attrs.push(`${escapeHtml(key)}="${escapeHtml(interpolate(String(rawValue), scope))}"`);
  }
  const styleEntries = Object.entries(node.styles);
  if (styleEntries.length > 0) {
    const css = styleEntries
      .map(([k, v]) => `${escapeHtml(k)}: ${escapeHtml(String(v))}`)
      .join("; ");
    attrs.push(`style="${css}"`);
  }

  // content/label shorthand becomes the element's text content.
  const shorthand =
    node.attributes.content !== undefined
      ? String(node.attributes.content)
      : node.attributes.label !== undefined
        ? String(node.attributes.label)
        : null;

  const attrStr = attrs.length > 0 ? ` ${attrs.join(" ")}` : "";
  if (voidElement) return `<${htmlTag}${attrStr} />`;

  const inner =
    node.children
      .map((child) => renderNode(child, scope, depth + 1, registry))
      .join("") +
    (shorthand !== null ? escapeHtml(interpolate(shorthand, scope)) : "");
  return `<${htmlTag}${attrStr}>${inner}</${htmlTag}>`;
}

/**
 * Create a component harness over the given component definitions or specs.
 * Throws {@link HarnessError} when a definition cannot be registered.
 */
export function createComponentHarness(
  components: Array<ComponentDefinition | Record<string, unknown>>
): ComponentHarness {
  const backing = createComponentRegistry();
  const registered = new Map<string, ComponentDefinition>();
  for (const component of components) {
    const result = backing.register(component as ComponentDefinition);
    if (!result.success || !result.definition) {
      const first = result.diagnostics.find((d) => d.severity === "error");
      throw new HarnessError(
        first?.message ??
          `Failed to register component '${String((component as ComponentDefinition).name)}'`
      );
    }
    registered.set(result.definition.name, result.definition);
  }

  return {
    list(): string[] {
      return Array.from(registered.keys());
    },
    render(name: string, options: RenderOptions = {}): RenderResult {
      const definition = registered.get(name);
      if (!definition) {
        throw new HarnessError(`Component '${name}' is not registered`);
      }
      const userProps: Scope = { ...(options.props ?? {}) };
      const validation = validateInstantiation(definition, userProps);
      if (!validation.valid) {
        const first = validation.diagnostics.find((d) => d.severity === "error");
        throw new HarnessError(
          `Invalid instantiation of component '${name}': ${first?.message ?? "validation failed"}`
        );
      }
      const defaults = definition.resolve({ attributes: userProps }).props ?? {};
      const scope: Scope = { ...defaults, ...userProps };
      const root = applySlots(
        definition.toElementNode(),
        normalizeSlots(options.slots as Record<string, Array<ElementNode | string>>)
      ) as ElementNode;
      const elements = collectElements(root);
      const html = renderNode(root, scope, 0, registered);
      return {
        html,
        text: stripTags(html),
        count(predicate: (el: unknown) => boolean): number {
          return elements.filter((el) => predicate(el)).length;
        },
        dump(): string {
          return html;
        },
      };
    },
  };
}
