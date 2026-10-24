import { describe, it, expect } from "vitest";
import { EventEmitter } from "node:events";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  LspServer,
  MemoryTransport,
  StreamTransport,
  LineIndex,
  applyContentChanges,
  computeDocumentDiagnostics,
  encodeMessage,
  LSP_SERVER_NAME,
  type LspDiagnostic,
  type LspCompletionItem,
} from "@nova/cli";

const VALID = 'component App { render { view { text(content: "Hi") } } }';
const UNTERMINATED = 'component App { render { view { text(content: "oops) } } }';

function makeServer() {
  const transport = new MemoryTransport();
  const exitCodes: number[] = [];
  const server = new LspServer(transport, { onExit: (code) => exitCodes.push(code) });
  server.listen();
  return { transport, server, exitCodes };
}

async function open(transport: MemoryTransport, uri: string, text: string, version = 1) {
  await transport.receive({
    jsonrpc: "2.0",
    method: "textDocument/didOpen",
    params: { textDocument: { uri, text, version } },
  });
}

function lastDiagnostics(transport: MemoryTransport): { uri: string; diagnostics: LspDiagnostic[] } {
  const notes = transport.lastNotifications("textDocument/publishDiagnostics") as Array<{
    params: { uri: string; diagnostics: LspDiagnostic[] };
  }>;
  expect(notes.length).toBeGreaterThan(0);
  return notes[notes.length - 1].params;
}

function response(transport: MemoryTransport, id: number): any {
  const found = transport.sent.find((m) => (m as { id?: number }).id === id);
  expect(found).toBeDefined();
  return found;
}

describe("Nova LSP server — lifecycle", () => {
  it("advertises the expected capabilities on initialize", async () => {
    const { transport } = makeServer();
    await transport.receive({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    const result = response(transport, 1).result;
    expect(result.serverInfo.name).toBe(LSP_SERVER_NAME);
    expect(result.capabilities.textDocumentSync.change).toBe(2);
    expect(result.capabilities.codeActionProvider).toBeTruthy();
    expect(result.capabilities.hoverProvider).toBe(true);
    expect(result.capabilities.completionProvider).toBeTruthy();
    expect(result.capabilities.definitionProvider).toBe(true);
  });

  it("replies MethodNotFound for unknown requests", async () => {
    const { transport } = makeServer();
    await transport.receive({ jsonrpc: "2.0", id: 9, method: "textDocument/formatting", params: {} });
    expect(response(transport, 9).error.code).toBe(-32601);
  });

  it("exits with 0 after shutdown and 1 without", async () => {
    const a = makeServer();
    await a.transport.receive({ jsonrpc: "2.0", id: 1, method: "shutdown", params: null });
    await a.transport.receive({ jsonrpc: "2.0", method: "exit" });
    expect(a.exitCodes).toEqual([0]);

    const b = makeServer();
    await b.transport.receive({ jsonrpc: "2.0", method: "exit" });
    expect(b.exitCodes).toEqual([1]);
  });
});

describe("Nova LSP server — diagnostics", () => {
  it("publishes no blocking diagnostics for a clean document", async () => {
    const { transport } = makeServer();
    await open(transport, "file:///App.nv", VALID);
    const published = lastDiagnostics(transport);
    expect(published.uri).toBe("file:///App.nv");
    expect(published.diagnostics.filter((d) => d.severity === 1)).toEqual([]);
  });

  it("publishes a blocking error with an LSP range for an unterminated string", async () => {
    const { transport } = makeServer();
    await open(transport, "file:///App.nv", UNTERMINATED);
    const published = lastDiagnostics(transport);
    const err = published.diagnostics.find((d) => d.code === "NOVA-LANG-1003");
    expect(err).toBeDefined();
    expect(err!.severity).toBe(1);
    expect(err!.source).toBeTruthy();
    expect(err!.range.start.line).toBe(0);
  });

  it("updates the document and re-publishes on incremental didChange", async () => {
    const { server, transport } = makeServer();
    await open(transport, "file:///App.nv", "component App { render { view {} } }");
    await transport.receive({
      jsonrpc: "2.0",
      method: "textDocument/didChange",
      params: {
        textDocument: { uri: "file:///App.nv", version: 2 },
        contentChanges: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, text: "// hello\n" }],
      },
    });
    expect(server.getDocument("file:///App.nv")!.text.startsWith("// hello\n")).toBe(true);
    expect(lastDiagnostics(transport).uri).toBe("file:///App.nv");
  });

  it("clears diagnostics on didClose", async () => {
    const { transport } = makeServer();
    await open(transport, "file:///App.nv", UNTERMINATED);
    await transport.receive({
      jsonrpc: "2.0",
      method: "textDocument/didClose",
      params: { textDocument: { uri: "file:///App.nv" } },
    });
    expect(lastDiagnostics(transport).diagnostics).toEqual([]);
  });
});

describe("Nova LSP server — code actions", () => {
  it("returns an applicable quick fix whose edit fixes the diagnostic", async () => {
    const { transport } = makeServer();
    const uri = "file:///App.nv";
    await open(transport, uri, UNTERMINATED);
    const err = lastDiagnostics(transport).diagnostics.find((d) => d.code === "NOVA-LANG-1003")!;

    await transport.receive({
      jsonrpc: "2.0",
      id: 2,
      method: "textDocument/codeAction",
      params: { textDocument: { uri }, range: err.range, context: { diagnostics: [] } },
    });
    const actions = response(transport, 2).result;
    expect(Array.isArray(actions)).toBe(true);
    expect(actions.length).toBeGreaterThan(0);
    expect(actions[0].kind).toBe("quickfix");

    const edits = actions[0].edit.changes[uri];
    expect(edits.length).toBeGreaterThan(0);
    const fixed = applyContentChanges(
      UNTERMINATED,
      edits.map((e: { range: unknown; newText: string }) => ({ range: e.range as never, text: e.newText }))
    );
    const after = computeDocumentDiagnostics({ uri, text: fixed, version: 1 });
    expect(after.diagnostics.some((d) => d.code === "NOVA-LANG-1003")).toBe(false);
  });
});

describe("Nova LSP server — hover, completion, definition", () => {
  it("hovers an element tag and the component name", async () => {
    const { transport } = makeServer();
    const uri = "file:///App.nv";
    await open(transport, uri, VALID);
    const index = new LineIndex(VALID);

    await transport.receive({
      jsonrpc: "2.0",
      id: 3,
      method: "textDocument/hover",
      params: { textDocument: { uri }, position: index.positionAt(VALID.indexOf("view")) },
    });
    const elementHover = response(transport, 3).result;
    expect(elementHover.contents.value).toContain("element");
    expect(elementHover.contents.value).toContain("view");

    await transport.receive({
      jsonrpc: "2.0",
      id: 4,
      method: "textDocument/hover",
      params: { textDocument: { uri }, position: index.positionAt(VALID.indexOf("App")) },
    });
    expect(response(transport, 4).result.contents.value).toContain("component");
  });

  it("offers element, keyword, attribute and state completions", async () => {
    const { transport } = makeServer();
    const uri = "file:///App.nv";
    const src = "component App { state count = 0 render { view {} } }";
    await open(transport, uri, src);

    await transport.receive({
      jsonrpc: "2.0",
      id: 5,
      method: "textDocument/completion",
      params: { textDocument: { uri }, position: { line: 0, character: 0 } },
    });
    const items: LspCompletionItem[] = response(transport, 5).result.items;
    const labels = items.map((i) => i.label);
    expect(labels).toContain("view");
    expect(labels).toContain("render");
    expect(labels).toContain("content");
    expect(labels).toContain("count");
    // The tag aliases complete alongside the canonical elements.
    expect(labels).toContain("btn");
    expect(labels).toContain("img");
    expect(labels).toContain("h1");
    const heading = items.find((i) => i.label === "h1");
    expect(heading?.detail).toContain("heading");
    expect(heading?.documentation).toContain('level: "1"');
  });

  it("goes to the component declaration for a PascalCase name", async () => {
    const { transport } = makeServer();
    const uri = "file:///App.nv";
    await open(transport, uri, VALID);
    const index = new LineIndex(VALID);
    await transport.receive({
      jsonrpc: "2.0",
      id: 6,
      method: "textDocument/definition",
      params: { textDocument: { uri }, position: index.positionAt(VALID.indexOf("App")) },
    });
    const def = response(transport, 6).result;
    expect(def.uri).toBe(uri);
    expect(def.range.start.line).toBe(0);
  });
});

describe("LSP wire framing", () => {
  it("encodes Content-Length framed messages", () => {
    const framed = encodeMessage({ jsonrpc: "2.0", method: "x" });
    expect(framed.startsWith("Content-Length: ")).toBe(true);
    expect(framed).toContain("\r\n\r\n");
  });

  it("decodes messages split arbitrarily across chunks", () => {
    const input = new EventEmitter();
    const writes: string[] = [];
    const output = { write: (chunk: string | Buffer) => (writes.push(chunk.toString()), true) };
    const transport = new StreamTransport(input, output);
    const received: unknown[] = [];
    transport.onMessage((m) => received.push(m));

    const stream = Buffer.from(
      encodeMessage({ jsonrpc: "2.0", method: "a" }) + encodeMessage({ jsonrpc: "2.0", method: "b" }),
      "utf8"
    );
    for (let i = 0; i < stream.length; i += 7) {
      input.emit("data", stream.subarray(i, i + 7));
    }
    expect(received).toHaveLength(2);
    expect((received[0] as { method: string }).method).toBe("a");
    expect((received[1] as { method: string }).method).toBe("b");

    transport.send({ jsonrpc: "2.0", method: "out" });
    expect(writes[0]).toContain("Content-Length: ");
  });
});

describe("nova lsp — real stdio entrypoint", () => {
  it("serves initialize + didOpen over the built CLI", async () => {
    const cli = path.resolve("packages/cli/dist/bin.js");
    if (!fs.existsSync(cli)) return;

    const child = spawn(process.execPath, [cli, "lsp"], { stdio: ["pipe", "pipe", "pipe"] });
    let buffer = Buffer.alloc(0);
    const messages: any[] = [];

    child.stdout.on("data", (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        const headerEnd = buffer.indexOf("\r\n\r\n");
        if (headerEnd === -1) break;
        const match = /Content-Length:\s*(\d+)/i.exec(buffer.subarray(0, headerEnd).toString("utf8"));
        if (!match) break;
        const length = Number(match[1]);
        const bodyStart = headerEnd + 4;
        if (buffer.length < bodyStart + length) break;
        messages.push(JSON.parse(buffer.subarray(bodyStart, bodyStart + length).toString("utf8")));
        buffer = buffer.subarray(bodyStart + length);
      }
    });

    const send = (message: unknown) => child.stdin.write(encodeMessage(message));
    send({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    send({
      jsonrpc: "2.0",
      method: "textDocument/didOpen",
      params: { textDocument: { uri: "file:///A.nv", text: UNTERMINATED, version: 1 } },
    });

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timed out waiting for publishDiagnostics")), 8000);
      const poll = setInterval(() => {
        if (messages.some((m) => m.method === "textDocument/publishDiagnostics")) {
          clearTimeout(timer);
          clearInterval(poll);
          resolve();
        }
      }, 25);
    });

    const published = messages.find((m) => m.method === "textDocument/publishDiagnostics");
    expect(published.params.uri).toBe("file:///A.nv");
    expect(published.params.diagnostics.some((d: LspDiagnostic) => d.code === "NOVA-LANG-1003")).toBe(true);

    send({ jsonrpc: "2.0", id: 2, method: "shutdown", params: null });
    send({ jsonrpc: "2.0", method: "exit" });
    const code = await new Promise<number | null>((resolve) => child.on("exit", resolve));
    expect(code).toBe(0);
  }, 15000);
});
