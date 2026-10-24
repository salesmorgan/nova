import { describe, it, expect, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  validateNovaContract,
  validateNovaValue,
  contractFromOpenApi,
  matchContractEndpoint,
  contractPathMatches,
  NOVA_CONTRACT_FILE,
} from "@nova/project-model";
import { WebCompiler, ProjectPipeline } from "@nova/web-engine";
import { contractGenerateResult, contractCheckResult } from "@nova/cli";

const OPENAPI = {
  openapi: "3.0.0",
  info: { title: "Orders", version: "1.0.0" },
  paths: {
    "/api/orders": {
      get: {
        operationId: "listOrders",
        responses: {
          "200": {
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["rows"],
                  properties: {
                    rows: {
                      type: "array",
                      items: { $ref: "#/components/schemas/Order" },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
  },
  components: {
    schemas: {
      Order: {
        type: "object",
        required: ["id", "total"],
        properties: {
          id: { type: "number" },
          total: { type: "number" },
          customer: { $ref: "#/components/schemas/Customer" },
        },
      },
      Customer: {
        type: "object",
        required: ["name"],
        properties: { name: { type: "string" } },
      },
    },
  },
};

const dirs: string[] = [];

function tempProject(files: Record<string, string> = {}): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nova-contract-"));
  dirs.push(dir);
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "nova.project.json"),
    JSON.stringify({ name: "Contracts", version: "0.1.0", schemaVersion: 1, entry: "src/index.nv" })
  );
  fs.writeFileSync(path.join(dir, "src", "index.nv"), 'component App { render { view { text(content: "hi") } } }');
  for (const [name, content] of Object.entries(files)) {
    const target = path.join(dir, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
  return dir;
}

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir !== undefined && fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("the contract: the model", () => {
  it("accepts a contract with schemas and endpoints", () => {
    const result = validateNovaContract({
      version: 1,
      schemas: { Order: { type: "object", properties: { id: { type: "number" } }, required: ["id"] } },
      endpoints: { orders: { method: "GET", path: "/api/orders", response: { type: "array" } } },
    });
    expect(result.valid).toBe(true);
    expect(result.contract?.endpoints.orders?.path).toBe("/api/orders");
  });

  it("refuses a contract with an unknown version", () => {
    const result = validateNovaContract({ version: 99, endpoints: {} });
    expect(result.valid).toBe(false);
    expect(result.diagnostics[0]?.message).toContain("Unsupported contract version");
  });

  it("refuses a broken reference", () => {
    const result = validateNovaContract({
      version: 1,
      schemas: {},
      endpoints: { orders: { method: "GET", path: "/api/orders", response: { $ref: "#/schemas/Nope" } } },
    });
    expect(result.valid).toBe(false);
    expect(result.diagnostics[0]?.message).toContain("broken references");
  });

  it("refuses an endpoint without a path or a method", () => {
    const result = validateNovaContract({
      version: 1,
      endpoints: { orders: { method: "GET" }, other: { method: "GET", path: "api/x" } },
    });
    expect(result.valid).toBe(false);
    expect(result.diagnostics.length).toBe(2);
  });
});

describe("the contract: the checker", () => {
  const schemas = {
    Order: {
      type: "object" as const,
      required: ["id", "total"],
      properties: { id: { type: "number" as const }, total: { type: "number" as const } },
    },
  };

  it("accepts a value that matches", () => {
    expect(validateNovaValue({ id: 1, total: 2 }, schemas.Order, "", schemas)).toBeUndefined();
  });

  it("names the field that does not match", () => {
    const problem = validateNovaValue({ id: 1, total: "two" }, schemas.Order, "", schemas);
    expect(problem).toBeDefined();
    expect(problem).toContain("total");
    expect(problem).toContain("number");
  });

  it("names a missing required field", () => {
    const problem = validateNovaValue({ id: 1 }, schemas.Order, "", schemas);
    expect(problem).toContain("total");
    expect(problem).toContain("missing");
  });

  it("follows a reference", () => {
    const problem = validateNovaValue(
      { id: 1, total: 2 },
      { $ref: "#/schemas/Order" },
      "",
      schemas
    );
    expect(problem).toBeUndefined();
  });

  it("checks the items of an array", () => {
    const schema = { type: "array" as const, items: { $ref: "#/schemas/Order" } };
    const problem = validateNovaValue([{ id: 1, total: 2 }, { id: 2 }], schema, "", schemas);
    expect(problem).toContain("[1].total");
  });
});

describe("the contract: the paths", () => {
  it("matches a path with a parameter", () => {
    expect(contractPathMatches("/api/orders/{id}", "/api/orders/7")).toBe(true);
    expect(contractPathMatches("/api/orders/{id}", "/api/orders")).toBe(false);
    expect(contractPathMatches("/api/orders", "/api/orders/7")).toBe(false);
  });

  it("finds the endpoint of a URL", () => {
    const contract = {
      version: 1,
      schemas: {},
      endpoints: { order: { method: "GET", path: "/api/orders/{id}" } },
    };
    expect(matchContractEndpoint(contract, "/api/orders/7")?.method).toBe("GET");
    expect(matchContractEndpoint(contract, "/api/orders/7?full=1")?.method).toBe("GET");
    expect(matchContractEndpoint(contract, "/api/other")).toBeUndefined();
  });
});

describe("the contract: the generator", () => {
  it("turns an OpenAPI document into a contract", () => {
    const result = contractFromOpenApi(OPENAPI);
    expect(result.problems).toEqual([]);
    expect(result.endpointNames).toEqual(["listOrders"]);
    expect(result.schemaNames).toEqual(["Order", "Customer"]);
    const contract = result.contract!;
    expect(contract.endpoints.listOrders?.path).toBe("/api/orders");
    expect(contract.schemas.Order?.required).toEqual(["id", "total"]);
  });

  it("refuses a document that is not OpenAPI 3", () => {
    const result = contractFromOpenApi({ swagger: "2.0", paths: {} });
    expect(result.problems.length).toBeGreaterThan(0);
  });
});

describe("nova contract", () => {
  it("generates the contract of a project from an OpenAPI document", () => {
    const dir = tempProject({ "openapi.json": JSON.stringify(OPENAPI) });
    const result = contractGenerateResult(dir, "openapi.json");
    expect(result.exitCode).toBe(0);
    const written = JSON.parse(fs.readFileSync(path.join(dir, NOVA_CONTRACT_FILE), "utf-8"));
    expect(written.version).toBe(1);
    expect(written.endpoints.listOrders.path).toBe("/api/orders");
    expect(result.output).toContain("endpoint(s)");
  });

  it("refuses a document that does not exist", () => {
    const dir = tempProject();
    const result = contractGenerateResult(dir, "nope.json");
    expect(result.exitCode).toBe(2);
    expect(result.configError).toContain("does not exist");
  });

  it("checks the contract of a project", () => {
    const dir = tempProject({ [NOVA_CONTRACT_FILE]: JSON.stringify(contractFromOpenApi(OPENAPI).contract) });
    const result = contractCheckResult(dir);
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain("is valid");
  });

  it("reports a broken contract", () => {
    const dir = tempProject({ [NOVA_CONTRACT_FILE]: JSON.stringify({ version: 1, endpoints: { x: { method: "GET" } } }) });
    const result = contractCheckResult(dir);
    expect(result.exitCode).toBe(1);
    expect(result.configError).toContain("not valid");
  });
});

describe("the contract: the pipeline", () => {
  it("reports a data source the contract does not cover", () => {
    const dir = tempProject({
      [NOVA_CONTRACT_FILE]: JSON.stringify(contractFromOpenApi(OPENAPI).contract),
      "src/index.nv":
        'component App { state orders = load("/api/orders") state other = load("/api/other") render { view { text(content: "hi") } } }',
    });
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, "nova.project.json"), "utf-8"));
    manifest.contract = NOVA_CONTRACT_FILE;
    fs.writeFileSync(path.join(dir, "nova.project.json"), JSON.stringify(manifest));

    const result = ProjectPipeline.check(dir);
    const uncovered = result.diagnostics.find((d) => d.code === "NOVA-PROJ-3006");
    expect(uncovered).toBeDefined();
    expect(uncovered?.message).toContain("/api/other");
  });

  it("says nothing when every data source is covered", () => {
    const dir = tempProject({
      [NOVA_CONTRACT_FILE]: JSON.stringify(contractFromOpenApi(OPENAPI).contract),
      "src/index.nv":
        'component App { state orders = load("/api/orders") render { view { text(content: "hi") } } }',
    });
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, "nova.project.json"), "utf-8"));
    manifest.contract = NOVA_CONTRACT_FILE;
    fs.writeFileSync(path.join(dir, "nova.project.json"), JSON.stringify(manifest));

    const result = ProjectPipeline.check(dir);
    expect(result.diagnostics.filter((d) => d.code === "NOVA-PROJ-3006")).toEqual([]);
  });

  it("reports a contract file that does not exist", () => {
    const dir = tempProject();
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, "nova.project.json"), "utf-8"));
    manifest.contract = "nope.contract.json";
    fs.writeFileSync(path.join(dir, "nova.project.json"), JSON.stringify(manifest));

    const result = ProjectPipeline.check(dir);
    expect(result.diagnostics.some((d) => d.message.includes("nope.contract.json"))).toBe(true);
  });
});

describe("the contract: the page", () => {
  it("embeds the contract in the compiled page", () => {
    const contract = contractFromOpenApi(OPENAPI).contract!;
    const html = new WebCompiler().compileToHtml(
      { id: "1", tag: "view", attributes: {}, styles: {}, children: [] } as never,
      { enableReactivity: true, contract }
    );
    expect(html).toContain("__novaContract");
    expect(html).toContain("/api/orders");
  });
});
