/**
 * @nova/project-model — Custom Component SDK surface.
 *
 * A stable, framework-agnostic contract that lets code outside of `.nv` source
 * files (TypeScript/JavaScript packages, generators, and plugins) define
 * reusable components that the Nova renderer expands exactly like a native
 * component.
 *
 * The SDK is pure data plus deterministic lowering: a {@link ComponentSpec} is
 * validated and materialized into an {@link ElementNode} tree, then registered
 * in the {@link ProjectGraph} under a synthetic URI. From that point on the
 * existing `componentResolver`/`WebCompiler` pipeline expands it with no
 * special-casing.
 *
 * Design guarantees (why this is safe to embed in tooling):
 * - No DOM and no `eval`/`new Function`: specs are inert data.
 * - The only user code ever executed is an optional pure `render` function,
 *   invoked inside a try/catch; a throw becomes a diagnostic, never a crash.
 * - Materialization is deterministic: identical specs always produce identical
 *   element ids, so render caches and the Studio bridge stay correct.
 * - Nothing the spec provides is trusted blindly: names, tags, attribute keys,
 *   depth, and node counts are all validated and bounded.
 */

import type { ElementNode } from "./index.js";
import { Diagnostic, DiagnosticCodes } from "@nova/diagnostics";
import type { Impact, Recovery, Severity } from "@nova/diagnostics";

/**
 * Component API version implemented by this SDK. A spec may target a different
 * version; a mismatch is reported as `NOVA-EXT-8003` and is non-blocking.
 */
export const NOVA_COMPONENT_API_VERSION = 1;

/** Synthetic URI namespace for components registered by the SDK. */
export const SDK_COMPONENT_URI_PREFIX = "nova:sdk/";

/** Declared value type of a component prop. */
export type ComponentPropType = "string" | "number" | "boolean" | "any";

/** Declaration of a single component prop. */
export interface ComponentPropSpec {
  /** Expected type; used for validation/documentation. Defaults to `"any"`. */
  type?: ComponentPropType;
  /** When true, an instantiation that omits the prop is reported (unless a default exists). */
  required?: boolean;
  /**
   * Value used when an instantiation omits the prop. A prop with a default is
   * never reported as missing, even when `required` is also set.
   */
  default?: string | number | boolean;
  /** Human-readable description, surfaced in tooling. */
  description?: string;
}

/** An inert template node authored by an SDK component. */
export interface ComponentTemplateNode {
  /** Nova element tag (`view`, `text`, `button`, ...) or another component name. */
  tag: string;
  attributes?: Record<string, string | number | boolean>;
  styles?: Record<string, string | number>;
  children?: Array<ComponentTemplateNode | string>;
}

/** Context passed to an SDK component's optional `render` function. */
export interface ComponentRenderContext {
  readonly name: string;
  readonly apiVersion: number;
  readonly state: Readonly<Record<string, string | number | boolean>>;
}

/** Pure function form of a component template. Must not perform I/O. */
export type ComponentRenderFn = (ctx: ComponentRenderContext) => ComponentTemplateNode | string;

/** The authored description of a custom component. */
export interface ComponentSpec {
  /** PascalCase component name; must match the renderer's component tag rule. */
  name: string;
  /** Target component API version; defaults to {@link NOVA_COMPONENT_API_VERSION}. */
  apiVersion?: number;
  /** Wrapper tag when the template is a list/string. Defaults to `"div"`. */
  tag?: string;
  /** Declared props. */
  props?: Record<string, ComponentPropSpec>;
  /** Initial component state merged into descendant reactivity scope. */
  state?: Record<string, string | number | boolean>;
  /** Styles applied to the rendered root element. */
  styles?: Record<string, string | number>;
  /** Inert template: a single node, a list of nodes, or plain text. */
  template?: ComponentTemplateNode | ComponentTemplateNode[] | string;
  /** Dynamic template producer. Mutually exclusive with `template`. */
  render?: ComponentRenderFn;
}

/**
 * The context of a single component use-site (an instantiation), passed to a
 * resolver so it can honor slots and prop defaults.
 */
export interface ComponentInstantiation {
  /** Attributes written on the instantiation (e.g. `<SdkBadge label="Hi" />`). */
  attributes?: Record<string, string | number | boolean>;
  /** Child nodes enclosed by the instantiation; these fill the `default` slot. */
  children?: Array<ElementNode | string>;
}

/**
 * Richer resolver result. Returning a plain {@link ElementNode} is still fully
 * supported; a `ComponentResolution` additionally supplies instance props
 * (prop defaults) and named slot content.
 */
export interface ComponentResolution {
  /** The expanded root element. */
  root: ElementNode;
  /** Props to merge when the instantiation does not provide them (defaults). */
  props?: Record<string, string | number | boolean>;
  /** Slot content keyed by slot name (the default slot is `"default"`). */
  slots?: Record<string, Array<ElementNode | string>>;
}

/** Resolver contract accepted by the renderer's `componentResolver` option. */
export type ComponentResolver = (
  componentName: string,
  instantiation?: ComponentInstantiation
) => ElementNode | ComponentResolution | undefined;

/** A validated, materializable component definition. */
export interface ComponentDefinition {
  readonly name: string;
  readonly apiVersion: number;
  readonly tag: string;
  readonly props: Readonly<Record<string, ComponentPropSpec>>;
  readonly state: Readonly<Record<string, string | number | boolean>>;
  readonly styles: Readonly<Record<string, string | number>>;
  /** Re-validate the underlying spec in isolation. */
  validate(): Diagnostic[];
  /** Lower the spec to a fresh {@link ElementNode} tree (deterministic ids). */
  toElementNode(): ElementNode;
  /**
   * Lower the spec to a fresh tree for a specific instantiation, merging prop
   * defaults and forwarding the instantiation's children into the `default`
   * slot. `toElementNode()` is the zero-argument case.
   */
  resolve(instantiation?: ComponentInstantiation): ComponentResolution;
}

/** Result of {@link ComponentRegistry.register}. */
export interface RegisterComponentResult {
  success: boolean;
  diagnostics: Diagnostic[];
  definition?: ComponentDefinition;
}

/** Result of {@link validateInstantiation}. */
export interface InstantiationValidation {
  valid: boolean;
  diagnostics: Diagnostic[];
}

/** Registry of SDK components, resolvable by the renderer. */
export interface ComponentRegistry {
  register(component: ComponentDefinition | ComponentSpec): RegisterComponentResult;
  unregister(name: string): boolean;
  get(name: string): ComponentDefinition | undefined;
  has(name: string): boolean;
  list(): string[];
  clear(): void;
  /** A resolver compatible with `WebCompiler`'s `componentResolver` option. */
  createResolver(): ComponentResolver;
  /** Register every definition into a `ProjectGraph`. */
  registerInto(graph: ProjectGraphLike): Diagnostic[];
}

/**
 * Minimal structural view of the graph the registry registers into. Kept
 * structural (rather than importing the concrete class value) so the SDK has
 * no runtime dependency back on its own package entry point.
 */
export interface ProjectGraphLike {
  registerComponent(
    uri: string,
    name: string,
    root: ElementNode,
    projectRevision?: number
  ): { success: boolean; diagnostics: Diagnostic[] };
}

/** Thrown by {@link defineComponent} when a spec has blocking errors. */
export class ComponentDefinitionError extends Error {
  public readonly diagnostics: Diagnostic[];
  constructor(name: string, diagnostics: Diagnostic[]) {
    super(`Invalid component definition '${name}': ${diagnostics.map((d) => d.code).join(", ")}`);
    this.name = "ComponentDefinitionError";
    this.diagnostics = diagnostics;
  }
}

const COMPONENT_NAME_RE = /^[A-Z][A-Za-z0-9_]*$/;
const HTML_TAG_RE = /^[a-z][a-z0-9-]*$/;
const TEMPLATE_TAG_RE = /^[A-Za-z][A-Za-z0-9_-]*$/;
const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
// HTML attribute names may contain hyphens (`aria-label`, `data-x`).
const ATTR_KEY_RE = /^[A-Za-z][A-Za-z0-9_-]*$/;
// CSS property names may contain hyphens and custom-property leading double dash (`--brand`).
const CSS_KEY_RE = /^--[A-Za-z0-9_-]+$|^[A-Za-z][A-Za-z0-9_-]*$/;
const PROP_TYPES: ReadonlySet<string> = new Set(["string", "number", "boolean", "any"]);
const UNSAFE_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);
const MAX_TEMPLATE_DEPTH = 64;
const MAX_TEMPLATE_NODES = 4096;

function makeDiagnostic(
  id: string,
  code: string,
  severity: Severity,
  impact: Impact,
  recovery: Recovery,
  title: string,
  message: string
): Diagnostic {
  return {
    id,
    code,
    severity,
    impact,
    recovery,
    origin: "nova-component-sdk",
    title,
    message,
    fingerprint: `fp:${code}:${id}`,
    projectRevision: 0,
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPrimitive(value: unknown): value is string | number | boolean {
  return typeof value === "string" || typeof value === "number" || typeof value === "boolean";
}

function validatePrimitiveRecord(
  diagnostics: Diagnostic[],
  value: unknown,
  label: string,
  componentName: string,
  keyPattern: RegExp = IDENT_RE
): void {
  if (value === undefined) return;
  if (!isPlainObject(value)) {
    diagnostics.push(
      makeDiagnostic(
        `sdk-${label}-type`,
        DiagnosticCodes.PROJ_INVALID_CONFIG,
        "error",
        "blocking",
        "needs-user-action",
        "Invalid component definition",
        `Component '${componentName}' ${label} must be a plain object.`
      )
    );
    return;
  }
  for (const [key, entry] of Object.entries(value)) {
    if (!keyPattern.test(key) || UNSAFE_KEYS.has(key)) {
      diagnostics.push(
        makeDiagnostic(
          `sdk-${label}-key-${key}`,
          DiagnosticCodes.PROJ_INVALID_CONFIG,
          "error",
          "blocking",
          "needs-user-action",
          "Invalid component definition",
          `Component '${componentName}' ${label} key '${key}' is not a valid identifier.`
        )
      );
      continue;
    }
    if (!isPrimitive(entry)) {
      diagnostics.push(
        makeDiagnostic(
          `sdk-${label}-value-${key}`,
          DiagnosticCodes.PROJ_INVALID_CONFIG,
          "error",
          "blocking",
          "needs-user-action",
          "Invalid component definition",
          `Component '${componentName}' ${label} value for '${key}' must be a string, number, or boolean.`
        )
      );
    }
  }
}

function validateTemplateNode(
  diagnostics: Diagnostic[],
  node: unknown,
  componentName: string,
  path: string,
  depth: number,
  counter: { count: number }
): void {
  if (typeof node === "string") return;
  if (!isPlainObject(node)) {
    diagnostics.push(
      makeDiagnostic(
        `sdk-tmpl-shape-${path}`,
        DiagnosticCodes.PROJ_INVALID_CONFIG,
        "error",
        "blocking",
        "needs-user-action",
        "Invalid component template",
        `Component '${componentName}' template node at '${path}' must be an object or string.`
      )
    );
    return;
  }
  if (depth > MAX_TEMPLATE_DEPTH) {
    diagnostics.push(
      makeDiagnostic(
        `sdk-tmpl-depth-${path}`,
        DiagnosticCodes.PROJ_INVALID_CONFIG,
        "error",
        "blocking",
        "needs-user-action",
        "Invalid component template",
        `Component '${componentName}' template exceeds the maximum nesting depth of ${MAX_TEMPLATE_DEPTH}.`
      )
    );
    return;
  }
  counter.count++;
  if (counter.count > MAX_TEMPLATE_NODES) {
    diagnostics.push(
      makeDiagnostic(
        `sdk-tmpl-size`,
        DiagnosticCodes.PROJ_INVALID_CONFIG,
        "error",
        "blocking",
        "needs-user-action",
        "Invalid component template",
        `Component '${componentName}' template exceeds the maximum node count of ${MAX_TEMPLATE_NODES}.`
      )
    );
    return;
  }
  const tag = (node as { tag?: unknown }).tag;
  if (typeof tag !== "string" || !TEMPLATE_TAG_RE.test(tag)) {
    diagnostics.push(
      makeDiagnostic(
        `sdk-tmpl-tag-${path}`,
        DiagnosticCodes.PROJ_INVALID_CONFIG,
        "error",
        "blocking",
        "needs-user-action",
        "Invalid component template",
        `Component '${componentName}' template node at '${path}' has invalid tag '${String(tag)}'.`
      )
    );
  }
  validatePrimitiveRecord(
    diagnostics,
    (node as { attributes?: unknown }).attributes,
    `template attribute`,
    componentName,
    ATTR_KEY_RE
  );
  validatePrimitiveRecord(diagnostics, (node as { styles?: unknown }).styles, `template style`, componentName, CSS_KEY_RE);
  const children = (node as { children?: unknown }).children;
  if (children !== undefined) {
    if (!Array.isArray(children)) {
      diagnostics.push(
        makeDiagnostic(
          `sdk-tmpl-children-${path}`,
          DiagnosticCodes.PROJ_INVALID_CONFIG,
          "error",
          "blocking",
          "needs-user-action",
          "Invalid component template",
          `Component '${componentName}' template node at '${path}' children must be an array.`
        )
      );
      return;
    }
    children.forEach((child, index) => {
      validateTemplateNode(diagnostics, child, componentName, `${path}.${index}`, depth + 1, counter);
    });
  }
}

/**
 * Validate a component spec without defining it. Returns every diagnostic;
 * callers can treat any `severity === "error"` as blocking.
 */
export function validateComponentSpec(spec: unknown): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  if (!isPlainObject(spec)) {
    diagnostics.push(
      makeDiagnostic(
        "sdk-spec-shape",
        DiagnosticCodes.PROJ_INVALID_CONFIG,
        "error",
        "blocking",
        "needs-user-action",
        "Invalid component definition",
        "Component spec must be a plain object."
      )
    );
    return diagnostics;
  }
  const name = (spec as { name?: unknown }).name;
  const nameForMessages = typeof name === "string" && name.length > 0 ? name : "<anonymous>";

  if (typeof name !== "string" || !COMPONENT_NAME_RE.test(name)) {
    diagnostics.push(
      makeDiagnostic(
        "sdk-spec-name",
        DiagnosticCodes.PROJ_INVALID_CONFIG,
        "error",
        "blocking",
        "needs-user-action",
        "Invalid component definition",
        `Component name '${String(name)}' must be PascalCase and match ${COMPONENT_NAME_RE}.`
      )
    );
  }

  const apiVersion = (spec as { apiVersion?: unknown }).apiVersion;
  if (apiVersion !== undefined) {
    if (typeof apiVersion !== "number" || !Number.isInteger(apiVersion) || apiVersion < 1) {
      diagnostics.push(
        makeDiagnostic(
          "sdk-spec-apiVersion",
          DiagnosticCodes.PROJ_INVALID_CONFIG,
          "error",
          "blocking",
          "needs-user-action",
          "Invalid component definition",
          `Component '${nameForMessages}' apiVersion must be a positive integer.`
        )
      );
    } else if (apiVersion !== NOVA_COMPONENT_API_VERSION) {
      diagnostics.push(
        makeDiagnostic(
          "sdk-spec-api-version-mismatch",
          DiagnosticCodes.EXT_INCOMPATIBLE_API,
          "warning",
          "degraded",
          "continue",
          "Component API version incompatible",
          `Component '${nameForMessages}' targets component API v${apiVersion}, but this SDK implements v${NOVA_COMPONENT_API_VERSION}.`
        )
      );
    }
  }

  const tag = (spec as { tag?: unknown }).tag;
  if (tag !== undefined && (typeof tag !== "string" || !HTML_TAG_RE.test(tag))) {
    diagnostics.push(
      makeDiagnostic(
        "sdk-spec-tag",
        DiagnosticCodes.PROJ_INVALID_CONFIG,
        "error",
        "blocking",
        "needs-user-action",
        "Invalid component definition",
        `Component '${nameForMessages}' tag '${String(tag)}' must be a lowercase HTML tag name.`
      )
    );
  }

  const props = (spec as { props?: unknown }).props;
  if (props !== undefined) {
    if (!isPlainObject(props)) {
      diagnostics.push(
        makeDiagnostic(
          "sdk-spec-props",
          DiagnosticCodes.PROJ_INVALID_CONFIG,
          "error",
          "blocking",
          "needs-user-action",
          "Invalid component definition",
          `Component '${nameForMessages}' props must be a plain object.`
        )
      );
    } else {
      for (const [propName, propSpec] of Object.entries(props)) {
        if (!IDENT_RE.test(propName) || UNSAFE_KEYS.has(propName)) {
          diagnostics.push(
            makeDiagnostic(
              `sdk-spec-prop-name-${propName}`,
              DiagnosticCodes.PROJ_INVALID_CONFIG,
              "error",
              "blocking",
              "needs-user-action",
              "Invalid component definition",
              `Component '${nameForMessages}' prop '${propName}' is not a valid identifier.`
            )
          );
          continue;
        }
        if (!isPlainObject(propSpec)) {
          diagnostics.push(
            makeDiagnostic(
              `sdk-spec-prop-shape-${propName}`,
              DiagnosticCodes.PROJ_INVALID_CONFIG,
              "error",
              "blocking",
              "needs-user-action",
              "Invalid component definition",
              `Component '${nameForMessages}' prop '${propName}' must be an object.`
            )
          );
          continue;
        }
        const type = (propSpec as { type?: unknown }).type;
        if (type !== undefined && (typeof type !== "string" || !PROP_TYPES.has(type))) {
          diagnostics.push(
            makeDiagnostic(
              `sdk-spec-prop-type-${propName}`,
              DiagnosticCodes.PROJ_INVALID_CONFIG,
              "error",
              "blocking",
              "needs-user-action",
              "Invalid component definition",
              `Component '${nameForMessages}' prop '${propName}' has invalid type '${String(type)}'.`
            )
          );
        }
        const required = (propSpec as { required?: unknown }).required;
        if (required !== undefined && typeof required !== "boolean") {
          diagnostics.push(
            makeDiagnostic(
              `sdk-spec-prop-required-${propName}`,
              DiagnosticCodes.PROJ_INVALID_CONFIG,
              "error",
              "blocking",
              "needs-user-action",
              "Invalid component definition",
              `Component '${nameForMessages}' prop '${propName}' required flag must be a boolean.`
            )
          );
        }
        const description = (propSpec as { description?: unknown }).description;
        if (description !== undefined && typeof description !== "string") {
          diagnostics.push(
            makeDiagnostic(
              `sdk-spec-prop-desc-${propName}`,
              DiagnosticCodes.PROJ_INVALID_CONFIG,
              "error",
              "blocking",
              "needs-user-action",
              "Invalid component definition",
              `Component '${nameForMessages}' prop '${propName}' description must be a string.`
            )
          );
        }
        const defaultValue = (propSpec as { default?: unknown }).default;
        if (defaultValue !== undefined) {
          if (!isPrimitive(defaultValue)) {
            diagnostics.push(
              makeDiagnostic(
                `sdk-spec-prop-default-type-${propName}`,
                DiagnosticCodes.PROJ_INVALID_CONFIG,
                "error",
                "blocking",
                "needs-user-action",
                "Invalid component definition",
                `Component '${nameForMessages}' prop '${propName}' default must be a string, number, or boolean.`
              )
            );
          } else if (
            typeof type === "string" &&
            PROP_TYPES.has(type) &&
            type !== "any" &&
            typeof defaultValue !== type
          ) {
            diagnostics.push(
              makeDiagnostic(
                `sdk-spec-prop-default-mismatch-${propName}`,
                DiagnosticCodes.PROJ_INVALID_CONFIG,
                "warning",
                "degraded",
                "continue",
                "Component prop default type mismatch",
                `Component '${nameForMessages}' prop '${propName}' default is ${typeof defaultValue}, but type is declared '${type}'.`
              )
            );
          }
        }
      }
    }
  }

  validatePrimitiveRecord(diagnostics, (spec as { state?: unknown }).state, "state", nameForMessages, IDENT_RE);
  validatePrimitiveRecord(diagnostics, (spec as { styles?: unknown }).styles, "style", nameForMessages, CSS_KEY_RE);

  const template = (spec as { template?: unknown }).template;
  const render = (spec as { render?: unknown }).render;
  if (render !== undefined && typeof render !== "function") {
    diagnostics.push(
      makeDiagnostic(
        "sdk-spec-render",
        DiagnosticCodes.PROJ_INVALID_CONFIG,
        "error",
        "blocking",
        "needs-user-action",
        "Invalid component definition",
        `Component '${nameForMessages}' render must be a function.`
      )
    );
  }
  if (template === undefined && render === undefined) {
    diagnostics.push(
      makeDiagnostic(
        "sdk-spec-missing-template",
        DiagnosticCodes.PROJ_INVALID_CONFIG,
        "error",
        "blocking",
        "needs-user-action",
        "Invalid component definition",
        `Component '${nameForMessages}' must declare either a 'template' or a 'render' function.`
      )
    );
  }
  if (template !== undefined && render !== undefined) {
    diagnostics.push(
      makeDiagnostic(
        "sdk-spec-template-and-render",
        DiagnosticCodes.PROJ_INVALID_CONFIG,
        "error",
        "blocking",
        "needs-user-action",
        "Invalid component definition",
        `Component '${nameForMessages}' cannot declare both 'template' and 'render'; choose one.`
      )
    );
  }
  if (template !== undefined) {
    const counter = { count: 0 };
    if (Array.isArray(template)) {
      template.forEach((node, index) =>
        validateTemplateNode(diagnostics, node, nameForMessages, `t${index}`, 0, counter)
      );
    } else {
      validateTemplateNode(diagnostics, template, nameForMessages, "t0", 0, counter);
    }
  }

  return diagnostics;
}

function materializeNode(
  source: ComponentTemplateNode | string,
  componentName: string,
  path: string,
  diagnostics: Diagnostic[]
): ElementNode | string {
  if (typeof source === "string") return source;
  const element: ElementNode = {
    id: `nv-sdk:${componentName}:${path}`,
    tag: source.tag,
    attributes: {},
    styles: {},
    children: [],
  };
  if (isPlainObject(source.attributes)) {
    for (const [key, value] of Object.entries(source.attributes)) {
      if (UNSAFE_KEYS.has(key) || !isPrimitive(value)) continue;
      element.attributes[key] = value;
    }
  }
  if (isPlainObject(source.styles)) {
    for (const [key, value] of Object.entries(source.styles)) {
      if (UNSAFE_KEYS.has(key) || !isPrimitive(value)) continue;
      element.styles[key] = value;
    }
  }
  if (Array.isArray(source.children)) {
    source.children.forEach((child, index) => {
      element.children.push(materializeNode(child, componentName, `${path}.${index}`, diagnostics));
    });
  }
  return element;
}

function applyDefinitionStyles(
  root: ElementNode,
  styles: Readonly<Record<string, string | number>>
): void {
  for (const [key, value] of Object.entries(styles)) {
    if (UNSAFE_KEYS.has(key)) continue;
    if (root.styles[key] === undefined) root.styles[key] = value;
  }
}

function freezeShallow<T extends Record<string, unknown>>(value: T | undefined): Readonly<T> {
  const copy = { ...(value ?? {}) } as T;
  return Object.freeze(copy);
}

/**
 * Define a validated, materializable component. Throws a
 * {@link ComponentDefinitionError} if the spec has blocking errors; use
 * {@link validateComponentSpec} first to handle errors without exceptions.
 */
export function defineComponent(spec: ComponentSpec): ComponentDefinition {
  const diagnostics = validateComponentSpec(spec);
  const blocking = diagnostics.filter((d) => d.severity === "error");
  if (blocking.length > 0) {
    throw new ComponentDefinitionError(typeof spec?.name === "string" ? spec.name : "<anonymous>", blocking);
  }
  const name = spec.name;
  const apiVersion = spec.apiVersion ?? NOVA_COMPONENT_API_VERSION;
  const tag = spec.tag ?? "div";
  const frozenProps: Record<string, ComponentPropSpec> = {};
  for (const [propName, propSpec] of Object.entries(spec.props ?? {})) {
    frozenProps[propName] = Object.freeze({ ...propSpec });
  }
  const props: Readonly<Record<string, ComponentPropSpec>> = Object.freeze(frozenProps);
  const state = freezeShallow(spec.state as Record<string, unknown> | undefined) as Readonly<
    Record<string, string | number | boolean>
  >;
  const styles = freezeShallow(spec.styles as Record<string, unknown> | undefined) as Readonly<
    Record<string, string | number>
  >;
  const template = spec.template;
  const render = spec.render;

  return Object.freeze({
    name,
    apiVersion,
    tag,
    props,
    state,
    styles,
    validate(): Diagnostic[] {
      return validateComponentSpec(spec);
    },
    toElementNode(): ElementNode {
      const loweringDiagnostics: Diagnostic[] = [];
      let rootSource: ComponentTemplateNode | ComponentTemplateNode[] | string;

      if (render) {
        try {
          rootSource = render({ name, apiVersion, state });
        } catch (error) {
          throw new ComponentDefinitionError(name, [
            makeDiagnostic(
              "sdk-render-threw",
              DiagnosticCodes.PROJ_INVALID_CONFIG,
              "error",
              "blocking",
              "needs-user-action",
              "Component render failed",
              `Component '${name}' render function threw: ${error instanceof Error ? error.message : String(error)}`
            ),
          ]);
        }
        // Render output is dynamic and was not validated at define time.
        const renderCounter = { count: 0 };
        if (Array.isArray(rootSource)) {
          rootSource.forEach((node, index) =>
            validateTemplateNode(loweringDiagnostics, node, name, `r${index}`, 0, renderCounter)
          );
        } else {
          validateTemplateNode(loweringDiagnostics, rootSource, name, "r0", 0, renderCounter);
        }
        const renderErrors = loweringDiagnostics.filter((d) => d.severity === "error");
        if (renderErrors.length > 0) {
          throw new ComponentDefinitionError(name, renderErrors);
        }
      } else {
        rootSource = template as ComponentTemplateNode | ComponentTemplateNode[] | string;
      }

      let root: ElementNode;
      if (Array.isArray(rootSource)) {
        root = {
          id: `nv-sdk:${name}:root`,
          tag,
          attributes: {},
          styles: {},
          children: rootSource.map((child, index) =>
            materializeNode(child, name, `root.${index}`, loweringDiagnostics)
          ),
        };
      } else {
        const materialized = materializeNode(rootSource, name, "root", loweringDiagnostics);
        if (typeof materialized === "string") {
          root = { id: `nv-sdk:${name}:root`, tag, attributes: {}, styles: {}, children: [materialized] };
        } else {
          root = materialized;
        }
      }
      applyDefinitionStyles(root, styles);
      return root;
    },
    resolve(instantiation?: ComponentInstantiation): ComponentResolution {
      const attrs = instantiation?.attributes ?? {};
      const defaults: Record<string, string | number | boolean> = {};
      for (const [propName, propSpec] of Object.entries(props)) {
        if (propSpec.default === undefined) continue;
        if (Object.prototype.hasOwnProperty.call(attrs, propName)) continue;
        defaults[propName] = propSpec.default;
      }
      return {
        root: this.toElementNode(),
        props: defaults,
        slots: { default: instantiation?.children ? [...instantiation.children] : [] },
      };
    },
  });
}

/**
 * Validate an instantiation's attributes against a definition's declared
 * props: unknown props and type mismatches are informational warnings, while
 * missing required props are errors.
 */
export function validateInstantiation(
  definition: ComponentDefinition,
  attributes: Record<string, string | number | boolean> = {}
): InstantiationValidation {
  const diagnostics: Diagnostic[] = [];
  const attrs = attributes ?? {};

  // Unknown props are reported (informational warning) — they are usually a
  // typo or a prop the component does not declare.
  const declared = new Set(Object.keys(definition.props));
  for (const propName of Object.keys(attrs)) {
    if (declared.has(propName)) continue;
    if (propName.startsWith("data-") || propName.startsWith("aria-")) continue;
    diagnostics.push(
      makeDiagnostic(
        `sdk-inst-unknown-${definition.name}-${propName}`,
        DiagnosticCodes.PROJ_INVALID_CONFIG,
        "warning",
        "advisory",
        "continue",
        "Unknown component prop",
        `Component '${definition.name}' does not declare prop '${propName}'.`
      )
    );
  }

  for (const [propName, propSpec] of Object.entries(definition.props)) {
    const present = Object.prototype.hasOwnProperty.call(attrs, propName);
    if (!present) {
      if (propSpec.required && propSpec.default === undefined) {
        diagnostics.push(
          makeDiagnostic(
            `sdk-inst-missing-${definition.name}-${propName}`,
            DiagnosticCodes.PROJ_INVALID_CONFIG,
            "error",
            "blocking",
            "needs-user-action",
            "Missing required component prop",
            `Component '${definition.name}' requires prop '${propName}', but it was not provided.`
          )
        );
      }
      continue;
    }
    const expected = propSpec.type ?? "any";
    if (expected === "any") continue;
    const value = attrs[propName];
    if (typeof value !== expected) {
      diagnostics.push(
        makeDiagnostic(
          `sdk-inst-type-${definition.name}-${propName}`,
          DiagnosticCodes.PROJ_INVALID_CONFIG,
          "warning",
          "degraded",
          "continue",
          "Component prop type mismatch",
          `Component '${definition.name}' prop '${propName}' expects ${expected}, received ${typeof value}.`
        )
      );
    }
  }
  return { valid: diagnostics.every((d) => d.severity !== "error"), diagnostics };
}

function isComponentDefinition(value: unknown): value is ComponentDefinition {
  return (
    isPlainObject(value) &&
    typeof (value as { toElementNode?: unknown }).toElementNode === "function" &&
    typeof (value as { validate?: unknown }).validate === "function" &&
    typeof (value as { name?: unknown }).name === "string"
  );
}

/** Create an empty component registry. */
export function createComponentRegistry(): ComponentRegistry {
  const definitions = new Map<string, ComponentDefinition>();

  return {
    register(component: ComponentDefinition | ComponentSpec): RegisterComponentResult {
      let definition: ComponentDefinition;
      if (isComponentDefinition(component)) {
        definition = component;
      } else {
        const pre = validateComponentSpec(component);
        if (pre.some((d) => d.severity === "error")) {
          return { success: false, diagnostics: pre };
        }
        try {
          definition = defineComponent(component as ComponentSpec);
        } catch (error) {
          if (error instanceof ComponentDefinitionError) {
            return { success: false, diagnostics: error.diagnostics };
          }
          throw error;
        }
      }

      const existing = definitions.get(definition.name);
      if (existing && existing !== definition) {
        return {
          success: false,
          diagnostics: [
            makeDiagnostic(
              `sdk-registry-duplicate-${definition.name}`,
              DiagnosticCodes.EXT_RESOLUTION_FAILED,
              "error",
              "blocking",
              "needs-user-action",
              "Component already registered",
              `A component named '${definition.name}' is already registered. Unregister it before registering a replacement.`
            ),
          ],
        };
      }

      definitions.set(definition.name, definition);
      return {
        success: true,
        diagnostics: definition.validate().filter((d) => d.severity !== "error"),
        definition,
      };
    },

    unregister(name: string): boolean {
      return definitions.delete(name);
    },

    get(name: string): ComponentDefinition | undefined {
      return definitions.get(name);
    },

    has(name: string): boolean {
      return definitions.has(name);
    },

    list(): string[] {
      return Array.from(definitions.keys());
    },

    clear(): void {
      definitions.clear();
    },

    createResolver(): ComponentResolver {
      return (
        componentName: string,
        instantiation?: ComponentInstantiation
      ): ElementNode | ComponentResolution | undefined =>
        definitions.get(componentName)?.resolve(instantiation);
    },

    registerInto(graph: ProjectGraphLike): Diagnostic[] {
      const diagnostics: Diagnostic[] = [];
      for (const definition of definitions.values()) {
        // A spec can define fine but fail at lowering time (e.g. render throws);
        // registration must surface a diagnostic, not crash the pipeline.
        let root: ElementNode;
        try {
          root = definition.toElementNode();
        } catch (error) {
          if (error instanceof ComponentDefinitionError) {
            diagnostics.push(...error.diagnostics);
          } else {
            diagnostics.push(
              makeDiagnostic(
                `sdk-register-threw-${definition.name}`,
                DiagnosticCodes.PROJ_INVALID_CONFIG,
                "error",
                "blocking",
                "needs-user-action",
                "Component registration failed",
                `Component '${definition.name}' could not be registered: ${
                  error instanceof Error ? error.message : String(error)
                }`
              )
            );
          }
          continue;
        }
        const result = graph.registerComponent(
          `${SDK_COMPONENT_URI_PREFIX}${definition.name}`,
          definition.name,
          root
        );
        if (!result.success) {
          diagnostics.push(...result.diagnostics);
        }
      }
      return diagnostics;
    },
  };
}
