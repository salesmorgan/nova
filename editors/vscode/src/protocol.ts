/**
 * Dependency-free LSP client protocol for the Nova VS Code extension.
 *
 * Kept free of any `vscode` import so the framing and request/response
 * correlation can be unit-tested (and reused by other editors) directly.
 */

export interface JsonRpcMessage {
  jsonrpc?: "2.0";
  id?: number | string;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: unknown;
}

export interface NovaRange {
  start: { line: number; character: number };
  end: { line: number; character: number };
}

export interface NovaDiagnostic {
  range: NovaRange;
  severity: number;
  code?: string;
  source?: string;
  message: string;
  tags?: number[];
  relatedInformation?: Array<{ location: { uri: string; range: NovaRange }; message: string }>;
  data?: { diagnosticId?: string };
}

export interface NovaTextEdit {
  range: NovaRange;
  newText: string;
}

export interface NovaWorkspaceEdit {
  changes: Record<string, NovaTextEdit[]>;
}

export interface NovaCodeAction {
  title: string;
  kind: string;
  isPreferred?: boolean;
  edit?: NovaWorkspaceEdit;
  diagnostics?: NovaDiagnostic[];
}

export interface NovaCompletionItem {
  label: string;
  kind: number;
  detail?: string;
  documentation?: string;
  insertText?: string;
}

export interface NovaHover {
  contents: { kind: "markdown" | "plaintext"; value: string };
  range?: NovaRange;
}

export interface NovaLocation {
  uri: string;
  range: NovaRange;
}

export function encodeMessage(message: unknown): string {
  const json = JSON.stringify(message);
  return `Content-Length: ${Buffer.byteLength(json, "utf8")}\r\n\r\n${json}`;
}

export class MessageBuffer {
  private buffer: Buffer = Buffer.alloc(0);

  public push(chunk: Buffer | string): JsonRpcMessage[] {
    const incoming = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
    this.buffer = Buffer.concat([this.buffer, incoming]);

    const messages: JsonRpcMessage[] = [];
    for (;;) {
      const headerEnd = this.buffer.indexOf("\r\n\r\n");
      if (headerEnd === -1) break;
      const header = this.buffer.subarray(0, headerEnd).toString("utf8");
      const match = /^Content-Length:\s*(\d+)\s*$/im.exec(header);
      if (!match) {
        this.buffer = this.buffer.subarray(headerEnd + 4);
        continue;
      }
      const length = Number(match[1]);
      const bodyStart = headerEnd + 4;
      if (this.buffer.length < bodyStart + length) break;
      const body = this.buffer.subarray(bodyStart, bodyStart + length).toString("utf8");
      this.buffer = this.buffer.subarray(bodyStart + length);
      try {
        messages.push(JSON.parse(body) as JsonRpcMessage);
      } catch {
        // skip malformed frame; framing stays aligned via Content-Length
      }
    }
    return messages;
  }
}

export interface ClientTransport {
  send(message: unknown): void;
  onMessage(handler: (message: JsonRpcMessage) => void): void;
  onClose(handler: (code: number | null) => void): void;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
}

export class LspClient {
  private nextId = 1;
  private readonly pending = new Map<number | string, PendingRequest>();
  private readonly notificationHandlers = new Map<string, Array<(params: any) => void>>();
  private readonly requestHandlers = new Map<string, (params: any) => unknown>();
  private disposed = false;

  public constructor(private readonly transport: ClientTransport) {
    transport.onMessage((message) => this.handleMessage(message));
    transport.onClose(() => this.handleClose());
  }

  public request<T = unknown>(method: string, params?: unknown): Promise<T> {
    if (this.disposed) return Promise.reject(new Error("LSP client disposed"));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject });
      this.transport.send({ jsonrpc: "2.0", id, method, params });
    });
  }

  public notify(method: string, params?: unknown): void {
    if (this.disposed) return;
    this.transport.send({ jsonrpc: "2.0", method, params });
  }

  public onNotification(method: string, handler: (params: any) => void): { dispose: () => void } {
    const list = this.notificationHandlers.get(method) ?? [];
    list.push(handler);
    this.notificationHandlers.set(method, list);
    return {
      dispose: () => {
        const current = this.notificationHandlers.get(method);
        if (!current) return;
        const index = current.indexOf(handler);
        if (index >= 0) current.splice(index, 1);
      },
    };
  }

  public onRequest(method: string, handler: (params: any) => unknown): void {
    this.requestHandlers.set(method, handler);
  }

  public initialize(rootUri?: string, initializationOptions?: unknown): Promise<any> {
    return this.request("initialize", {
      processId: typeof process !== "undefined" ? process.pid : null,
      rootUri: rootUri ?? null,
      capabilities: {
        textDocument: {
          synchronization: { dynamicRegistration: false },
          publishDiagnostics: { relatedInformation: true, tagSupport: { valueSet: [1, 2] } },
          codeAction: { dynamicRegistration: false },
          hover: { contentFormat: ["markdown", "plaintext"] },
          completion: { completionItem: { documentationFormat: ["markdown", "plaintext"] } },
          definition: {},
        },
      },
      initializationOptions: initializationOptions ?? null,
    });
  }

  public initialized(): void {
    this.notify("initialized", {});
  }

  public shutdown(): Promise<null> {
    return this.request<null>("shutdown", null);
  }

  public exit(): void {
    this.notify("exit");
  }

  public didOpen(uri: string, languageId: string, version: number, text: string): void {
    this.notify("textDocument/didOpen", {
      textDocument: { uri, languageId, version, text },
    });
  }

  public didChange(uri: string, version: number, changes: Array<{ range?: NovaRange; text: string }>): void {
    this.notify("textDocument/didChange", {
      textDocument: { uri, version },
      contentChanges: changes,
    });
  }

  public didClose(uri: string): void {
    this.notify("textDocument/didClose", { textDocument: { uri } });
  }

  public codeAction(uri: string, range: NovaRange, diagnostics: NovaDiagnostic[] = []): Promise<NovaCodeAction[]> {
    return this.request<NovaCodeAction[]>("textDocument/codeAction", {
      textDocument: { uri },
      range,
      context: { diagnostics },
    });
  }

  public hover(uri: string, position: { line: number; character: number }): Promise<NovaHover | null> {
    return this.request<NovaHover | null>("textDocument/hover", {
      textDocument: { uri },
      position,
    });
  }

  public completion(
    uri: string,
    position: { line: number; character: number }
  ): Promise<{ items: NovaCompletionItem[] } | null> {
    return this.request("textDocument/completion", { textDocument: { uri }, position });
  }

  public definition(
    uri: string,
    position: { line: number; character: number }
  ): Promise<NovaLocation | null> {
    return this.request("textDocument/definition", { textDocument: { uri }, position });
  }

  public dispose(): void {
    this.disposed = true;
    this.rejectAll(new Error("LSP client disposed"));
  }

  private handleMessage(message: JsonRpcMessage): void {
    if (message.id !== undefined && message.method === undefined) {
      // Ids are correlated verbatim; a non-numeric string id must not become
      // NaN via Number() coercion. Numeric-string ids are matched as fallback.
      const pending =
        this.pending.get(message.id) ??
        (typeof message.id === "string" && /^\d+$/.test(message.id)
          ? this.pending.get(Number(message.id))
          : undefined);
      if (pending) {
        this.pending.delete(message.id);
        if (typeof message.id === "string") {
          const numericId = Number(message.id);
          if (!Number.isNaN(numericId)) this.pending.delete(numericId);
        }
        if (message.error !== undefined) {
          pending.reject(new Error(`LSP error: ${JSON.stringify(message.error)}`));
        } else {
          pending.resolve(message.result);
        }
      }
      return;
    }

    if (typeof message.method === "string") {
      if (message.id !== undefined) {
        const handler = this.requestHandlers.get(message.method);
        try {
          const result = handler ? handler(message.params) : null;
          this.transport.send({ jsonrpc: "2.0", id: message.id, result: result ?? null });
        } catch (error) {
          this.transport.send({
            jsonrpc: "2.0",
            id: message.id,
            error: { code: -32603, message: error instanceof Error ? error.message : String(error) },
          });
        }
        return;
      }
      for (const handler of this.notificationHandlers.get(message.method) ?? []) {
        handler(message.params);
      }
    }
  }

  private handleClose(): void {
    this.disposed = true;
    this.rejectAll(new Error("LSP connection closed"));
  }

  private rejectAll(error: Error): void {
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
  }
}
