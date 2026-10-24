import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  McpServer,
  McpMemoryTransport,
  mcpToolDefinitions,
  MCP_SERVER_NAME,
  MCP_MODERN_PROTOCOL_VERSION,
  MCP_LEGACY_PROTOCOL_VERSIONS,
  MCP_SUPPORTED_PROTOCOL_VERSIONS,
} from "@nova/cli";

const CLEAN = 'component App { render { view { text(content: "Hello") } } }';
const BROKEN = 'component App { render { view { text(content: "oops) } } }';

function makeProject(files: Record<string, string> = {}): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nova-mcp-"));
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "nova.project.json"),
    JSON.stringify({ name: "MCP", version: "0.1.0", schemaVersion: 1, entry: "src/index.nv" })
  );
  fs.writeFileSync(path.join(dir, "src", "index.nv"), CLEAN);
  for (const [name, content] of Object.entries(files)) {
    const target = path.join(dir, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
  return dir;
}

function makeServer(projectDir: string) {
  const transport = new McpMemoryTransport();
  const server = new McpServer(transport, { projectDir });
  server.listen();
  return { transport, server };
}

async function call(transport: McpMemoryTransport, name: string, args: Record<string, unknown> = {}) {
  const id = Math.floor(Math.random() * 100000);
  await transport.receive({
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name, arguments: args },
  });
  return transport.response(id);
}

function payload(response: any): any {
  expect(response).toBeDefined();
  expect(response.error).toBeUndefined();
  const result = response.result;
  expect(result.content[0].type).toBe("text");
  return JSON.parse(result.content[0].text);
}

describe("Nova MCP server — the lifecycle", () => {
  it("answers the legacy initialize handshake with the negotiated version", async () => {
    const { transport } = makeServer(makeProject());
    await transport.receive({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } },
    });
    const result = transport.response(1).result;
    expect(result.protocolVersion).toBe("2025-06-18");
    expect(result.serverInfo.name).toBe(MCP_SERVER_NAME);
    expect(result.capabilities.tools).toBeDefined();
  });

  it("falls back to its own version when the client asks for an unknown one", async () => {
    const { transport } = makeServer(makeProject());
    await transport.receive({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "1999-01-01" },
    });
    expect(transport.response(1).result.protocolVersion).toBe(MCP_LEGACY_PROTOCOL_VERSIONS[0]);
  });

  it("reports the supported versions through server/discover", async () => {
    const { transport } = makeServer(makeProject());
    await transport.receive({
      jsonrpc: "2.0",
      id: 2,
      method: "server/discover",
      params: { _meta: { "io.modelcontextprotocol/protocolVersion": MCP_MODERN_PROTOCOL_VERSION } },
    });
    const result = transport.response(2).result;
    expect(result.supportedVersions).toEqual([...MCP_SUPPORTED_PROTOCOL_VERSIONS]);
    expect(result._meta["io.modelcontextprotocol/serverInfo"].name).toBe(MCP_SERVER_NAME);
  });

  it("refuses an unsupported modern protocol version with the supported list", async () => {
    const { transport } = makeServer(makeProject());
    await transport.receive({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/list",
      params: { _meta: { "io.modelcontextprotocol/protocolVersion": "1900-01-01" } },
    });
    const error = transport.response(3).error;
    expect(error.code).toBe(-32022);
    expect(error.data.supported).toEqual([...MCP_SUPPORTED_PROTOCOL_VERSIONS]);
  });

  it("lists the tools in a deterministic order", async () => {
    const { transport } = makeServer(makeProject());
    await transport.receive({ jsonrpc: "2.0", id: 4, method: "tools/list", params: {} });
    const tools = transport.response(4).result.tools;
    expect(tools.map((t: { name: string }) => t.name)).toEqual(
      mcpToolDefinitions().map((t) => t.name)
    );
    for (const tool of tools) {
      expect(tool.description.length).toBeGreaterThan(10);
      expect(tool.inputSchema.type).toBe("object");
    }
  });

  it("replies MethodNotFound for an unknown method", async () => {
    const { transport } = makeServer(makeProject());
    await transport.receive({ jsonrpc: "2.0", id: 5, method: "resources/list", params: {} });
    expect(transport.response(5).error.code).toBe(-32601);
  });

  it("replies InvalidParams for an unknown tool", async () => {
    const { transport } = makeServer(makeProject());
    await transport.receive({
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: { name: "nova_nope", arguments: {} },
    });
    expect(transport.response(6).error.code).toBe(-32602);
  });
});

describe("Nova MCP server — the tools", () => {
  let projectDir = "";

  beforeEach(() => {
    projectDir = makeProject();
  });

  afterEach(() => {
    if (projectDir && fs.existsSync(projectDir)) fs.rmSync(projectDir, { recursive: true, force: true });
  });

  it("diagnoses the project and reports the counts", async () => {
    const { transport } = makeServer(projectDir);
    const body = payload(await call(transport, "nova_diagnose"));
    expect(body.project).toBe("MCP");
    expect(body.counts.total).toBe(0);
    expect(Array.isArray(body.diagnostics)).toBe(true);
  });

  it("reports a parse error with its code and location", async () => {
    fs.writeFileSync(path.join(projectDir, "src", "broken.nv"), BROKEN);
    const { transport } = makeServer(projectDir);
    const body = payload(await call(transport, "nova_diagnose", { path: "src/broken.nv" }));
    expect(body.diagnostics.length).toBeGreaterThan(0);
    const diag = body.diagnostics.find((d: { code: string }) => d.code === "NOVA-LANG-1003");
    expect(diag).toBeDefined();
    expect(diag.file).toBe("src/broken.nv");
    expect(diag.line).toBe(1);
  });

  it("explains a diagnostic code", async () => {
    const { transport } = makeServer(projectDir);
    const body = payload(await call(transport, "nova_explain", { code: "NOVA-LANG-1003" }));
    expect(body.code).toBe("NOVA-LANG-1003");
    expect(body.title.length).toBeGreaterThan(0);
    expect(body.summary.length).toBeGreaterThan(0);
    expect(body.remedy.length).toBeGreaterThan(0);
  });

  it("refuses to explain an unknown code", async () => {
    const { transport } = makeServer(projectDir);
    const response = await call(transport, "nova_explain", { code: "NOVA-NOPE-9999" });
    expect(response.result.isError).toBe(true);
    expect(response.result.content[0].text).toContain("Unknown diagnostic code");
  });

  it("lists the quick fixes without applying them", async () => {
    const { transport } = makeServer(projectDir);
    const body = payload(await call(transport, "nova_fix"));
    expect(Array.isArray(body.available)).toBe(true);
    expect(body.applied).toEqual([]);
  });

  it("applies a quick fix to the project", async () => {
    fs.writeFileSync(path.join(projectDir, "src", "broken.nv"), BROKEN);
    const { transport } = makeServer(projectDir);
    const listed = payload(await call(transport, "nova_fix", { path: "src/broken.nv" }));
    expect(listed.available.length).toBeGreaterThan(0);

    const body = payload(await call(transport, "nova_fix", { path: "src/broken.nv", apply: true }));
    expect(body.applied.length).toBeGreaterThan(0);
    expect(body.applied[0].file).toBe("src/broken.nv");
    expect(body.applied[0].transactionId.length).toBeGreaterThan(0);

    const after = fs.readFileSync(path.join(projectDir, "src", "broken.nv"), "utf-8");
    expect(after).not.toBe(BROKEN);
  });

  it("reads a project source file", async () => {
    const { transport } = makeServer(projectDir);
    const body = payload(await call(transport, "nova_read_source", { path: "src/index.nv" }));
    expect(body.path).toBe("src/index.nv");
    expect(body.text).toContain("Hello");
    expect(body.lines).toBeGreaterThan(0);
  });

  it("refuses to read a file outside the project", async () => {
    const { transport } = makeServer(projectDir);
    const response = await call(transport, "nova_read_source", { path: "../../../etc/passwd" });
    expect(response.result.isError).toBe(true);
  });

  it("searches the project sources", async () => {
    fs.writeFileSync(path.join(projectDir, "src", "other.nv"), 'component Other { render { view { text(content: "Hello") } } }');
    const { transport } = makeServer(projectDir);
    const body = payload(await call(transport, "nova_search", { query: "Hello" }));
    expect(body.matches.length).toBeGreaterThanOrEqual(2);
    expect(body.matches.every((m: { line: number }) => m.line >= 1)).toBe(true);
  });

  it("applies an edit, returns the inverse and undoes it", async () => {
    const { transport } = makeServer(projectDir);
    const before = fs.readFileSync(path.join(projectDir, "src", "index.nv"), "utf-8");
    const body = payload(
      await call(transport, "nova_apply_edit", {
        path: "src/index.nv",
        edits: [{ start: before.indexOf("Hello"), end: before.indexOf("Hello") + 5, newText: "Hi" }],
      })
    );
    expect(body.applied).toBe(true);
    expect(body.transactionId.length).toBeGreaterThan(0);
    const after = fs.readFileSync(path.join(projectDir, "src", "index.nv"), "utf-8");
    expect(after).toContain("Hi");
    expect(after).not.toContain("Hello");

    const undone = payload(await call(transport, "nova_undo", { path: "src/index.nv", inverse: body.inverse }));
    expect(undone.undone).toBe(true);
    expect(fs.readFileSync(path.join(projectDir, "src", "index.nv"), "utf-8")).toBe(before);
  });

  it("refuses an edit that was prepared against a stale file", async () => {
    const { transport } = makeServer(projectDir);
    const response = await call(transport, "nova_apply_edit", {
      path: "src/index.nv",
      edits: [{ start: 0, end: 1, newText: "X" }],
      expectedTextHash: "0000000000000000",
    });
    expect(response.result.isError).toBe(true);
    expect(response.result.content[0].text).toContain("changed since");
  });

  it("refuses an edit outside the project", async () => {
    const { transport } = makeServer(projectDir);
    const response = await call(transport, "nova_apply_edit", {
      path: "../escape.nv",
      edits: [{ start: 0, end: 1, newText: "X" }],
    });
    expect(response.result.isError).toBe(true);
  });

  it("refuses an out-of-bounds edit", async () => {
    const { transport } = makeServer(projectDir);
    const response = await call(transport, "nova_apply_edit", {
      path: "src/index.nv",
      edits: [{ start: 0, end: 999999, newText: "X" }],
    });
    expect(response.result.isError).toBe(true);
  });
});

describe("nova mcp — the real stdio entrypoint", () => {
  it("serves initialize and tools/list over the built CLI", async () => {
    const cli = path.resolve("packages/cli/dist/bin.js");
    if (!fs.existsSync(cli)) return;

    const dir = makeProject();
    const child = spawn(process.execPath, [cli, "mcp", "--project", dir], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    try {
      const lines: string[] = [];
      let buffer = "";
      child.stdout.setEncoding("utf-8");
      child.stdout.on("data", (chunk: string) => {
        buffer += chunk;
        let index = buffer.indexOf("\n");
        while (index !== -1) {
          const line = buffer.slice(0, index).trim();
          buffer = buffer.slice(index + 1);
          if (line !== "") lines.push(line);
          index = buffer.indexOf("\n");
        }
      });

      child.stdin.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } },
        }) + "\n"
      );

      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("timed out waiting for the MCP response")), 8000);
        const poll = setInterval(() => {
          if (lines.length > 0) {
            clearTimeout(timer);
            clearInterval(poll);
            resolve();
          }
        }, 25);
      });

      const first = JSON.parse(lines[0]);
      expect(first.id).toBe(1);
      expect(first.result.protocolVersion).toBe("2025-06-18");
      expect(first.result.serverInfo.name).toBe(MCP_SERVER_NAME);

      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }) + "\n");
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("timed out waiting for tools/list")), 8000);
        const poll = setInterval(() => {
          if (lines.length > 1) {
            clearTimeout(timer);
            clearInterval(poll);
            resolve();
          }
        }, 25);
      });
      const second = JSON.parse(lines[1]);
      expect(second.result.tools.length).toBeGreaterThan(3);
    } finally {
      child.kill("SIGTERM");
      await new Promise((r) => setTimeout(r, 300));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
