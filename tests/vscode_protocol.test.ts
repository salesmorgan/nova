import { describe, it, expect } from "vitest";
import { LspServer } from "@nova/cli";
import {
  LspClient,
  MessageBuffer,
  encodeMessage,
  type ClientTransport,
  type JsonRpcMessage,
} from "../editors/vscode/src/protocol";

const UNTERMINATED = 'component App { render { view { text(content: "oops) } } }';

function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

describe("Nova extension protocol — framing", () => {
  it("round-trips Content-Length framed messages across split chunks", () => {
    const buffer = new MessageBuffer();
    const stream = Buffer.from(
      encodeMessage({ jsonrpc: "2.0", method: "a" }) + encodeMessage({ jsonrpc: "2.0", method: "b" }),
      "utf8"
    );
    const decoded: JsonRpcMessage[] = [];
    for (let i = 0; i < stream.length; i += 5) {
      decoded.push(...buffer.push(stream.subarray(i, i + 5)));
    }
    expect(decoded.map((m) => m.method)).toEqual(["a", "b"]);
  });
});

describe("Nova extension protocol — client mechanics", () => {
  it("correlates responses, rejects errors and dispatches notifications/requests", async () => {
    const sent: any[] = [];
    let handler: ((m: JsonRpcMessage) => void) | undefined;
    const transport: ClientTransport = {
      send: (m) => sent.push(m),
      onMessage: (h) => {
        handler = h;
      },
      onClose: () => {},
    };
    const client = new LspClient(transport);

    const first = client.request("x", { a: 1 });
    expect(sent[0].method).toBe("x");
    expect(sent[0].id).toBe(1);
    handler!({ jsonrpc: "2.0", id: 1, result: { ok: true } });
    await expect(first).resolves.toEqual({ ok: true });

    const second = client.request("y");
    handler!({ jsonrpc: "2.0", id: 2, error: { code: -32601, message: "nf" } });
    await expect(second).rejects.toThrow(/nf/);

    const notes: unknown[] = [];
    client.onNotification("note", (params) => notes.push(params));
    handler!({ jsonrpc: "2.0", method: "note", params: { v: 1 } });
    expect(notes).toEqual([{ v: 1 }]);

    client.onRequest("ping", () => ({ pong: true }));
    handler!({ jsonrpc: "2.0", id: 99, method: "ping" });
    expect(sent.find((m) => m.id === 99).result).toEqual({ pong: true });
  });

  it("rejects in-flight requests when the transport closes", async () => {
    let close: ((code: number | null) => void) | undefined;
    const transport: ClientTransport = {
      send: () => {},
      onMessage: () => {},
      onClose: (h) => {
        close = h;
      },
    };
    const client = new LspClient(transport);
    const pending = client.request("slow");
    close!(1);
    await expect(pending).rejects.toThrow(/closed/);
  });
});

describe("Nova extension client <-> LspServer interop", () => {
  function connect() {
    let serverHandler: ((m: unknown) => void) | undefined;
    let clientHandler: ((m: JsonRpcMessage) => void) | undefined;

    const clientTransport: ClientTransport = {
      send: (m) => queueMicrotask(() => serverHandler?.(m)),
      onMessage: (h) => {
        clientHandler = h;
      },
      onClose: () => {},
    };
    const serverTransport = {
      send: (m: unknown) => queueMicrotask(() => clientHandler?.(m as JsonRpcMessage)),
      onMessage: (h: (m: unknown) => void) => {
        serverHandler = h;
      },
    };

    const server = new LspServer(serverTransport, { onExit: () => {} });
    server.listen();
    const client = new LspClient(clientTransport);
    return { client, server };
  }

  it("initializes, then streams diagnostics, code actions, hover and completion", async () => {
    const { client } = connect();
    const init = await client.initialize("file:///workspace");
    expect(init.capabilities.codeActionProvider).toBeTruthy();
    client.initialized();

    const notifications: any[] = [];
    client.onNotification("textDocument/publishDiagnostics", (params) => notifications.push(params));

    client.didOpen("file:///App.nv", "nova", 1, UNTERMINATED);
    await tick();
    expect(notifications.length).toBeGreaterThan(0);
    const published = notifications[notifications.length - 1];
    expect(published.uri).toBe("file:///App.nv");
    const err = published.diagnostics.find((d: any) => d.code === "NOVA-LANG-1003");
    expect(err).toBeDefined();

    const actions = await client.codeAction("file:///App.nv", err.range);
    expect(actions.length).toBeGreaterThan(0);
    expect(actions[0].edit?.changes["file:///App.nv"].length).toBeGreaterThan(0);

    const hover = await client.hover("file:///App.nv", { line: 0, character: 25 });
    expect(hover?.contents.value).toContain("element");

    const completion = await client.completion("file:///App.nv", { line: 0, character: 0 });
    expect(completion?.items.some((i) => i.label === "view")).toBe(true);

    const location = await client.definition("file:///App.nv", { line: 0, character: 10 });
    expect(location?.uri).toBe("file:///App.nv");
  });
});
