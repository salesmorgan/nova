/**
 * The API contract (F-25) and the response validation it enables (F-19).
 *
 * Nova used to accept any URL as a data source: the shape of the answer was
 * only known to the person who wrote the page, so a backend that changed its
 * shape broke the page silently. A contract is the shared answer: a file in
 * the project that says what each endpoint returns, and what the runtime
 * checks the answer against.
 *
 * The contract is generated from the backend's OpenAPI document
 * (`nova contract generate openapi.json`), but it is a plain JSON file, so it
 * can also be written by hand.
 *
 * ```json
 * {
 *   "version": 1,
 *   "schemas": {
 *     "Order": { "type": "object", "properties": { "id": { "type": "number" } }, "required": ["id"] }
 *   },
 *   "endpoints": {
 *     "orders": { "method": "GET", "path": "/api/orders", "response": { "type": "array", "items": { "$ref": "#/schemas/Order" } } }
 *   }
 * }
 * ```
 */

import type { Diagnostic } from "@nova/diagnostics";
import { DiagnosticCodes } from "@nova/diagnostics";

/** The contract format version this build understands. */
export const NOVA_CONTRACT_VERSION = 1;

/** The name of the contract file in a project. */
export const NOVA_CONTRACT_FILE = "nova.contract.json";

export type NovaSchemaType =
  | "string"
  | "number"
  | "boolean"
  | "object"
  | "array"
  | "null"
  | "integer";

export interface NovaSchema {
  type?: NovaSchemaType | NovaSchemaType[];
  properties?: Record<string, NovaSchema>;
  required?: string[];
  items?: NovaSchema;
  enum?: unknown[];
  /** A local reference into the contract's `schemas` map (`#/schemas/Name`). */
  $ref?: string;
}

export interface NovaContractEndpoint {
  method: string;
  path: string;
  response?: NovaSchema;
}

export interface NovaContract {
  version: number;
  schemas: Record<string, NovaSchema>;
  endpoints: Record<string, NovaContractEndpoint>;
}

/**
 * The real-time streams of a project (F-21).
 *
 * A stream is a Server-Sent Events endpoint. Every event names the queries
 * it invalidates, so the runtime refetches them and the page updates itself.
 */
export interface NovaRealtimeStream {
  /** The SSE endpoint. */
  url: string;
  /**
   * The queries an event invalidates, when the event does not name them
   * itself. An event may carry its own `invalidate` list instead.
   */
  invalidates?: string[];
}

export interface NovaRealtimeConfig {
  streams: NovaRealtimeStream[];
}

export interface NovaContractValidation {
  valid: boolean;
  contract?: NovaContract;
  diagnostics: Diagnostic[];
}

const HTTP_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]);

function diag(
  id: string,
  message: string,
  uri: string,
  projectRevision: number,
  severity: "error" | "warning" = "error"
): Diagnostic {
  return {
    id,
    code: DiagnosticCodes.PROJ_INVALID_CONFIG,
    severity,
    impact: severity === "error" ? "blocking" : "advisory",
    recovery: "needs-user-action",
    origin: "nova-project-model",
    title: "Invalid API contract",
    message,
    fingerprint: `fp:${DiagnosticCodes.PROJ_INVALID_CONFIG}:${uri}:contract:${id}`,
    projectRevision,
    primary: { uri, start: 0, end: 0 },
  };
}

/**
 * Check a schema node. Returns the problems it found; an empty array means
 * the node is a schema the runtime can validate against.
 */
export function validateNovaSchema(
  schema: unknown,
  path: string,
  problems: string[] = []
): string[] {
  if (schema === undefined || schema === null) return problems;
  if (typeof schema !== "object" || Array.isArray(schema)) {
    problems.push(`${path}: a schema must be an object`);
    return problems;
  }
  const node = schema as NovaSchema;
  if (node.$ref !== undefined) {
    if (typeof node.$ref !== "string" || !node.$ref.startsWith("#/schemas/")) {
      problems.push(`${path}: a reference must look like '#/schemas/Name'`);
    }
    return problems;
  }
  if (node.type !== undefined) {
    const types = Array.isArray(node.type) ? node.type : [node.type];
    for (const type of types) {
      if (
        type !== "string" &&
        type !== "number" &&
        type !== "boolean" &&
        type !== "object" &&
        type !== "array" &&
        type !== "null" &&
        type !== "integer"
      ) {
        problems.push(`${path}: '${String(type)}' is not a known type`);
      }
    }
  }
  if (node.type === "object" || node.properties !== undefined) {
    if (node.properties !== undefined) {
      if (typeof node.properties !== "object" || node.properties === null || Array.isArray(node.properties)) {
        problems.push(`${path}: 'properties' must be an object`);
      } else {
        for (const [name, child] of Object.entries(node.properties)) {
          validateNovaSchema(child, `${path}.${name}`, problems);
        }
      }
    }
    if (node.required !== undefined) {
      if (!Array.isArray(node.required) || node.required.some((n) => typeof n !== "string")) {
        problems.push(`${path}: 'required' must be a list of names`);
      }
    }
  }
  if (node.items !== undefined) {
    validateNovaSchema(node.items, `${path}[]`, problems);
  }
  if (node.enum !== undefined && !Array.isArray(node.enum)) {
    problems.push(`${path}: 'enum' must be a list`);
  }
  return problems;
}

/**
 * Parse and check a contract document. A malformed contract is a
 * configuration error, not a finding: the caller decides what to do with it.
 */
export function validateNovaContract(
  rawJson: unknown,
  uri = NOVA_CONTRACT_FILE,
  projectRevision = 1
): NovaContractValidation {
  const diagnostics: Diagnostic[] = [];
  if (typeof rawJson !== "object" || rawJson === null || Array.isArray(rawJson)) {
    diagnostics.push(diag("not-an-object", "The contract must be a JSON object.", uri, projectRevision));
    return { valid: false, diagnostics };
  }
  const raw = rawJson as Record<string, unknown>;
  if (raw.version !== NOVA_CONTRACT_VERSION) {
    diagnostics.push(
      diag(
        "version",
        `Unsupported contract version '${String(raw.version)}'. This build understands version ${NOVA_CONTRACT_VERSION}.`,
        uri,
        projectRevision
      )
    );
    return { valid: false, diagnostics };
  }

  const schemas: Record<string, NovaSchema> = {};
  if (raw.schemas !== undefined) {
    if (typeof raw.schemas !== "object" || raw.schemas === null || Array.isArray(raw.schemas)) {
      diagnostics.push(diag("schemas", "'schemas' must be an object.", uri, projectRevision));
      return { valid: false, diagnostics };
    }
    for (const [name, schema] of Object.entries(raw.schemas as Record<string, unknown>)) {
      const problems = validateNovaSchema(schema, `schemas.${name}`);
      if (problems.length > 0) {
        diagnostics.push(
          diag(`schema-${name}`, `The schema '${name}' is invalid: ${problems.join("; ")}.`, uri, projectRevision)
        );
        continue;
      }
      schemas[name] = schema as NovaSchema;
    }
    if (diagnostics.length > 0) return { valid: false, diagnostics };
  }

  const endpoints: Record<string, NovaContractEndpoint> = {};
  if (raw.endpoints === undefined) {
    diagnostics.push(diag("endpoints", "The contract has no 'endpoints'.", uri, projectRevision));
    return { valid: false, diagnostics };
  }
  if (typeof raw.endpoints !== "object" || raw.endpoints === null || Array.isArray(raw.endpoints)) {
    diagnostics.push(diag("endpoints", "'endpoints' must be an object.", uri, projectRevision));
    return { valid: false, diagnostics };
  }
  for (const [name, endpoint] of Object.entries(raw.endpoints as Record<string, unknown>)) {
    if (typeof endpoint !== "object" || endpoint === null || Array.isArray(endpoint)) {
      diagnostics.push(diag(`endpoint-${name}`, `The endpoint '${name}' must be an object.`, uri, projectRevision));
      continue;
    }
    const spec = endpoint as Record<string, unknown>;
    const method = typeof spec.method === "string" ? spec.method.toUpperCase() : "";
    if (!HTTP_METHODS.has(method)) {
      diagnostics.push(
        diag(`endpoint-${name}-method`, `The endpoint '${name}' needs a known HTTP method.`, uri, projectRevision)
      );
      continue;
    }
    const path = typeof spec.path === "string" ? spec.path : "";
    if (!path.startsWith("/")) {
      diagnostics.push(
        diag(`endpoint-${name}-path`, `The endpoint '${name}' needs a path that starts with '/'.`, uri, projectRevision)
      );
      continue;
    }
    let response: NovaSchema | undefined;
    if (spec.response !== undefined) {
      const problems = validateNovaSchema(spec.response, `endpoints.${name}.response`);
      if (problems.length > 0) {
        diagnostics.push(
          diag(
            `endpoint-${name}-response`,
            `The response of '${name}' is invalid: ${problems.join("; ")}.`,
            uri,
            projectRevision
          )
        );
        continue;
      }
      response = spec.response as NovaSchema;
    }
    endpoints[name] = { method, path, ...(response !== undefined ? { response } : {}) };
  }
  if (diagnostics.length > 0) return { valid: false, diagnostics };

  // A reference must point at a schema that exists.
  const referenceProblems: string[] = [];
  const walk = (schema: NovaSchema | undefined, path: string): void => {
    if (!schema) return;
    if (schema.$ref !== undefined) {
      const name = schema.$ref.slice("#/schemas/".length);
      if (schemas[name] === undefined) referenceProblems.push(`${path}: unknown schema '${name}'`);
      return;
    }
    for (const [name, child] of Object.entries(schema.properties ?? {})) walk(child, `${path}.${name}`);
    walk(schema.items, `${path}[]`);
  };
  for (const [name, schema] of Object.entries(schemas)) walk(schema, `schemas.${name}`);
  for (const [name, endpoint] of Object.entries(endpoints)) walk(endpoint.response, `endpoints.${name}.response`);
  if (referenceProblems.length > 0) {
    diagnostics.push(
      diag("references", `The contract has broken references: ${referenceProblems.join("; ")}.`, uri, projectRevision)
    );
    return { valid: false, diagnostics };
  }

  return { valid: true, contract: { version: NOVA_CONTRACT_VERSION, schemas, endpoints }, diagnostics };
}

/**
 * Check a value against a schema.
 *
 * This function is the contract's whole truth about a response, and it runs
 * in two places: in the browser (over every answer a data source gets) and
 * in the CLI (over a fixture). The runtime therefore embeds *this* source
 * into the page, so the function may not reference anything outside its own
 * body - the check is written as an inner closure for that reason.
 *
 * It returns the first mismatch as a readable sentence, or undefined when the
 * value matches.
 */
export function validateNovaValue(
  value: unknown,
  schema: NovaSchema | undefined,
  path: string,
  schemas?: Record<string, NovaSchema>
): string | undefined {
  const check = (
    current: unknown,
    node: NovaSchema | undefined,
    at: string
  ): string | undefined => {
    if (node === undefined || node === null) return undefined;
    if (node.$ref !== undefined) {
      const name = node.$ref.startsWith("#/schemas/") ? node.$ref.slice("#/schemas/".length) : "";
      const target = schemas === undefined ? undefined : schemas[name];
      if (target === undefined) return undefined;
      return check(current, target, at);
    }
    const where = at === "" ? "the response" : at;

    if (node.enum !== undefined && Array.isArray(node.enum)) {
      const found = node.enum.some((option) => option === current);
      if (!found) {
        const allowed = node.enum.map((option) => JSON.stringify(option)).join(", ");
        return where + " is " + JSON.stringify(current) + ", which is not one of " + allowed;
      }
    }

    const types =
      node.type === undefined ? [] : Array.isArray(node.type) ? node.type : [node.type];
    if (types.length > 0) {
      let matches = false;
      for (const type of types) {
        if (type === "string" && typeof current === "string") matches = true;
        else if (type === "number" && typeof current === "number") matches = true;
        else if (type === "integer" && typeof current === "number" && Number.isInteger(current))
          matches = true;
        else if (type === "boolean" && typeof current === "boolean") matches = true;
        else if (type === "null" && current === null) matches = true;
        else if (
          type === "object" &&
          typeof current === "object" &&
          current !== null &&
          !Array.isArray(current)
        )
          matches = true;
        else if (type === "array" && Array.isArray(current)) matches = true;
      }
      if (!matches) {
        let actual = "null";
        if (current !== null) {
          if (Array.isArray(current)) actual = "array";
          else if (typeof current === "number") actual = "number";
          else actual = typeof current;
        }
        return where + " is " + actual + ", but the contract says " + types.join(" or ");
      }
    }

    if (Array.isArray(current)) {
      if (node.items !== undefined) {
        for (let i = 0; i < current.length; i++) {
          const problem = check(current[i], node.items, at + "[" + i + "]");
          if (problem !== undefined) return problem;
        }
      }
      return undefined;
    }

    if (current !== null && typeof current === "object") {
      const record = current as Record<string, unknown>;
      for (const name of node.required ?? []) {
        if (record[name] === undefined) {
          return (at === "" ? name : at + "." + name) + " is missing";
        }
      }
      for (const [name, child] of Object.entries(node.properties ?? {})) {
        if (record[name] === undefined) continue;
        const problem = check(record[name], child, at === "" ? name : at + "." + name);
        if (problem !== undefined) return problem;
      }
    }

    return undefined;
  };

  return check(value, schema, path);
}

/**
 * The path of a URL: the part the server routes on - the pathname, without
 * the scheme, the host, the query string or the fragment. A contract path is
 * matched against this, so `https://api.example.com/orders?page=2` and
 * `/orders` are the same endpoint.
 */
export function urlPathOf(url: string): string {
  let rest = String(url);
  const scheme = rest.indexOf("://");
  if (scheme !== -1) {
    rest = rest.slice(scheme + 3);
    const slash = rest.indexOf("/");
    rest = slash === -1 ? "/" : rest.slice(slash);
  }
  const withoutFragment = rest.split("#")[0] ?? rest;
  const withoutQuery = withoutFragment.split("?")[0] ?? withoutFragment;
  return withoutQuery === "" ? "/" : withoutQuery;
}

/**
 * Does a contract path match a URL path? A contract path may name a
 * parameter (`/api/orders/{id}`), which matches one path segment.
 */
export function contractPathMatches(pattern: string, urlPath: string): boolean {
  if (pattern === urlPath) return true;
  const patternParts = pattern.split("/");
  const pathParts = urlPath.split("/");
  if (patternParts.length !== pathParts.length) return false;
  for (let i = 0; i < patternParts.length; i++) {
    const expected = patternParts[i] ?? "";
    const actual = pathParts[i] ?? "";
    if (expected.startsWith("{") && expected.endsWith("}")) {
      if (actual === "") return false;
      continue;
    }
    if (expected !== actual) return false;
  }
  return true;
}

/** The endpoint of a contract that answers a URL, if there is one. */
export function matchContractEndpoint(
  contract: NovaContract | undefined,
  url: string,
  method = "GET"
): NovaContractEndpoint | undefined {
  if (contract === undefined) return undefined;
  const path = urlPathOf(url);
  let fallback: NovaContractEndpoint | undefined;
  for (const endpoint of Object.values(contract.endpoints)) {
    if (!contractPathMatches(endpoint.path, path)) continue;
    if (endpoint.method === method.toUpperCase()) return endpoint;
    if (fallback === undefined) fallback = endpoint;
  }
  return fallback;
}

/**
 * The schema the runtime should check a URL's answer against, or undefined
 * when the contract says nothing about that URL.
 */
export function contractSchemaFor(
  contract: NovaContract | undefined,
  url: string,
  method = "GET"
): NovaSchema | undefined {
  return matchContractEndpoint(contract, url, method)?.response;
}

// ---------------------------------------------------------------------------
// The generator: an OpenAPI document becomes a contract
// ---------------------------------------------------------------------------

function openApiSchema(schema: unknown): NovaSchema | undefined {
  if (typeof schema !== "object" || schema === null || Array.isArray(schema)) return undefined;
  const raw = schema as Record<string, unknown>;

  if (typeof raw.$ref === "string") {
    const match = /^#\/components\/schemas\/(.+)$/.exec(raw.$ref);
    if (match === null) return undefined;
    // The referenced schema is copied into the contract's own schema map, so
    // the reference stays a reference (a cycle is fine that way).
    return { $ref: `#/schemas/${match[1] ?? ""}` };
  }

  const out: NovaSchema = {};
  if (typeof raw.type === "string") out.type = raw.type as NovaSchemaType;
  if (Array.isArray(raw.enum)) out.enum = raw.enum as unknown[];
  if (Array.isArray(raw.required)) {
    out.required = raw.required.filter((n): n is string => typeof n === "string");
  }
  if (typeof raw.properties === "object" && raw.properties !== null && !Array.isArray(raw.properties)) {
    out.properties = {};
    for (const [name, child] of Object.entries(raw.properties as Record<string, unknown>)) {
      const converted = openApiSchema(child);
      if (converted !== undefined) out.properties[name] = converted;
    }
  }
  if (raw.items !== undefined) {
    const items = openApiSchema(raw.items);
    if (items !== undefined) out.items = items;
  }
  return out;
}

export interface OpenApiConversionResult {
  contract?: NovaContract;
  /** The names of the schemas the document declares. */
  schemaNames: string[];
  /** The endpoints the document declares. */
  endpointNames: string[];
  problems: string[];
}

/**
 * Convert an OpenAPI 3 document into a Nova contract. The document's
 * `components.schemas` become the contract's schemas, and every operation
 * with a JSON response becomes an endpoint.
 */
export function contractFromOpenApi(rawJson: unknown): OpenApiConversionResult {
  const problems: string[] = [];
  const schemaNames: string[] = [];
  const endpointNames: string[] = [];
  if (typeof rawJson !== "object" || rawJson === null || Array.isArray(rawJson)) {
    return { schemaNames, endpointNames, problems: ["The OpenAPI document must be a JSON object."] };
  }
  const doc = rawJson as Record<string, unknown>;
  if (typeof doc.openapi !== "string" || !doc.openapi.startsWith("3.")) {
    problems.push("The document is not an OpenAPI 3 document.");
  }

  const schemas: Record<string, NovaSchema> = {};
  const components = doc.components as Record<string, unknown> | undefined;
  const componentSchemas = (components?.schemas ?? {}) as Record<string, unknown>;
  for (const [name, schema] of Object.entries(componentSchemas)) {
    const converted = openApiSchema(schema);
    if (converted === undefined) {
      problems.push(`The schema '${name}' could not be read.`);
      continue;
    }
    schemas[name] = converted;
    schemaNames.push(name);
  }

  const endpoints: Record<string, NovaContractEndpoint> = {};
  const paths = doc.paths as Record<string, unknown> | undefined;
  if (typeof paths !== "object" || paths === null || Array.isArray(paths)) {
    problems.push("The document has no 'paths'.");
    return { schemaNames, endpointNames, problems };
  }

  for (const [path, operations] of Object.entries(paths)) {
    if (typeof operations !== "object" || operations === null || Array.isArray(operations)) continue;
    for (const [method, operation] of Object.entries(operations as Record<string, unknown>)) {
      const upper = method.toUpperCase();
      if (!HTTP_METHODS.has(upper)) continue;
      if (typeof operation !== "object" || operation === null) continue;
      const spec = operation as Record<string, unknown>;
      const name =
        typeof spec.operationId === "string" && spec.operationId !== ""
          ? spec.operationId
          : `${upper.toLowerCase()} ${path}`;
      const responses = (spec.responses ?? {}) as Record<string, unknown>;
      const success =
        (responses["200"] as Record<string, unknown> | undefined) ??
        (responses["201"] as Record<string, unknown> | undefined) ??
        (responses["default"] as Record<string, unknown> | undefined);
      const endpoint: NovaContractEndpoint = { method: upper, path };
      if (typeof success === "object" && success !== null) {
        const content = (success.content ?? {}) as Record<string, unknown>;
        const json = content["application/json"] as Record<string, unknown> | undefined;
        if (json !== undefined && json.schema !== undefined) {
          const converted = openApiSchema(json.schema);
          if (converted !== undefined) endpoint.response = converted;
        }
      }
      endpoints[name] = endpoint;
      endpointNames.push(name);
    }
  }

  if (Object.keys(endpoints).length === 0) {
    problems.push("The document declares no endpoints.");
  }

  return {
    contract: { version: NOVA_CONTRACT_VERSION, schemas, endpoints },
    schemaNames,
    endpointNames,
    problems,
  };
}
