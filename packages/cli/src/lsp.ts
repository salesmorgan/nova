/**
 * Nova Language Server (stdio JSON-RPC, LSP 3.17 subset) — GAP-DIAG-03.
 *
 * Dependency-light by design: implements the wire protocol with Node built-ins
 * only (no `vscode-languageserver`). Reuses `@nova/language` for parsing and
 * diagnostics and `@nova/diagnostics` for codes and quick-fix edits.
 */

import {
  Tokenizer,
  Parser,
  collectAccessibilityDiagnostics,
  NOVA_ELEMENT_CATALOG,
  ARIA_ATTRIBUTES,
  TAG_ALIASES,
  type ParseResult,
} from "@nova/language";
import {
  type Diagnostic,
  type CodeAction,
  type Severity,
} from "@nova/diagnostics";

export const LSP_SERVER_NAME = "nova-language-server";
export const LSP_SERVER_VERSION = "0.1.0";

export interface LspPosition {
  line: number;
  character: number;
}

export interface LspRange {
  start: LspPosition;
  end: LspPosition;
}

export interface LspDiagnostic {
  range: LspRange;
  severity: 1 | 2 | 3 | 4;
  code: string;
  source: string;
  message: string;
  tags?: number[];
  relatedInformation?: Array<{ location: { uri: string; range: LspRange }; message: string }>;
  data?: { diagnosticId: string };
}

export interface LspTextEdit {
  range: LspRange;
  newText: string;
}

export interface LspWorkspaceEdit {
  changes: Record<string, LspTextEdit[]>;
}

export interface LspCodeAction {
  title: string;
  kind: string;
  diagnostics?: LspDiagnostic[];
  isPreferred?: boolean;
  edit?: LspWorkspaceEdit;
}

export interface LspCompletionItem {
  label: string;
  kind: number;
  detail?: string;
  documentation?: string;
  insertText?: string;
}

export interface LspLocation {
  uri: string;
  range: LspRange;
}

export interface LspHover {
  contents: { kind: "markdown" | "plaintext"; value: string };
  range?: LspRange;
}

export interface LspTransport {
  onMessage(handler: (message: unknown) => void): void;
  send(message: unknown): void;
}

export interface LspServerOptions {
  onExit?: (code: number) => void;
  onPublishDiagnostics?: (uri: string, diagnostics: LspDiagnostic[], version: number | undefined) => void;
}

export interface DocumentDiagnosticsOptions {
  uri: string;
  text: string;
  version?: number;
  projectRevision?: number;
}

export interface DocumentDiagnosticsResult {
  parseResult: ParseResult;
  diagnostics: Diagnostic[];
}

const LSP_SEVERITY: Record<Severity, 1 | 2 | 3 | 4> = {
  error: 1,
  warning: 2,
  info: 3,
  hint: 4,
};

const KEYWORDS = [
  "component",
  "render",
  "state",
  "style",
  "page",
  "if",
  "else",
  "for",
  "in",
  "true",
  "false",
];

const COMMON_ATTRIBUTES = [
  "content",
  "label",
  "title",
  "href",
  "src",
  "alt",
  "class",
  "id",
  "name",
  "value",
  "type",
  "placeholder",
  "model",
  "onClick",
  "onChange",
  "onInput",
  "disabled",
  "checked",
  "selected",
  "animation",
  "trigger",
  "duration",
];

export function computeLineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

export class LineIndex {
  private readonly starts: number[];

  public constructor(private readonly text: string) {
    this.starts = computeLineStarts(text);
  }

  public get lineCount(): number {
    return this.starts.length;
  }

  public offsetAt(position: LspPosition): number {
    const line = Math.max(0, Math.min(position.line, this.starts.length - 1));
    const lineStart = this.starts[line];
    const nextStart = line + 1 < this.starts.length ? this.starts[line + 1] : this.text.length;
    const character = Math.max(0, position.character);
    let offset = Math.min(lineStart + character, nextStart);
    // Never land inside (or just past) a CRLF pair: positions in the \r..\n
    // span clamp to the terminator start so edits cannot split \r and \n.
    if (offset > lineStart) {
      const prev = this.text.charCodeAt(offset - 1);
      if (prev === 13 && offset < nextStart) {
        offset -= 1;
      } else if (prev === 10 && offset - 2 >= lineStart && this.text.charCodeAt(offset - 2) === 13) {
        offset -= 2;
      }
    }
    return offset;
  }

  public positionAt(offset: number): LspPosition {
    const clamped = Math.max(0, Math.min(offset, this.text.length));
    let low = 0;
    let high = this.starts.length - 1;
    let line = 0;
    while (low <= high) {
      const mid = (low + high) >> 1;
      if (this.starts[mid] <= clamped) {
        line = mid;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }
    return { line, character: clamped - this.starts[line] };
  }

  public rangeAt(start: number, end: number): LspRange {
    const safeEnd = end < start ? start : end;
    return { start: this.positionAt(start), end: this.positionAt(safeEnd) };
  }
}

export function applyContentChanges(
  text: string,
  changes: Array<{ range?: LspRange; text: string }>
): string {
  let result = text;
  for (const change of changes) {
    if (!change.range) {
      result = change.text;
      continue;
    }
    const index = new LineIndex(result);
    const start = index.offsetAt(change.range.start);
    const end = index.offsetAt(change.range.end);
    result = result.slice(0, start) + change.text + result.slice(end);
  }
  return result;
}

export function computeDocumentDiagnostics(
  options: DocumentDiagnosticsOptions
): DocumentDiagnosticsResult {
  const revision = options.projectRevision ?? 1;
  const version = options.version ?? 1;
  const tokens = new Tokenizer(options.text).tokenize();
  const parser = new Parser(tokens, options.uri, version, revision);
  const parseResult = parser.parse();
  const diagnostics = [...parseResult.diagnostics];
  if (parseResult.root) {
    diagnostics.push(
      ...collectAccessibilityDiagnostics(parseResult.root, options.uri, version, revision)
    );
  }
  return { parseResult, diagnostics };
}

export type LineIndexResolver = (uri: string) => LineIndex | undefined;

function resolveRangeIndex(relUri: string, primaryUri: string | undefined, index: LineIndex, resolveIndex: LineIndexResolver | undefined): LineIndex {
  if (resolveIndex && primaryUri !== undefined && relUri !== primaryUri) {
    const other = resolveIndex(relUri);
    if (other) return other;
  }
  return index;
}

export function toLspDiagnostic(
  diag: Diagnostic,
  index: LineIndex,
  options: { primaryUri?: string; resolveIndex?: LineIndexResolver } = {}
): LspDiagnostic {
  const start = diag.primary?.start ?? 0;
  const end = diag.primary?.end ?? start;
  const lsp: LspDiagnostic = {
    range: index.rangeAt(start, end),
    severity: LSP_SEVERITY[diag.severity] ?? 3,
    code: diag.code,
    source: diag.origin || "nova",
    message: diag.title ? `${diag.title}: ${diag.message}` : diag.message,
    data: { diagnosticId: diag.id },
  };
  if (diag.tags && diag.tags.length > 0) {
    lsp.tags = diag.tags.map((tag) => (tag === "deprecated" ? 2 : 1));
  }
  if (diag.related && diag.related.length > 0) {
    lsp.relatedInformation = diag.related.map((rel) => ({
      location: {
        uri: rel.location.uri,
        range: resolveRangeIndex(
          rel.location.uri,
          options.primaryUri,
          index,
          options.resolveIndex
        ).rangeAt(rel.location.start, rel.location.end),
      },
      message: rel.message,
    }));
  }
  return lsp;
}

function toLspCodeAction(
  diag: Diagnostic,
  fix: CodeAction,
  index: LineIndex,
  options: { primaryUri?: string; resolveIndex?: LineIndexResolver } = {}
): LspCodeAction | undefined {
  if (!fix.edits || fix.edits.length === 0) return undefined;
  const changes: Record<string, LspTextEdit[]> = {};
  for (const edit of fix.edits) {
    const bucket = changes[edit.uri] ?? (changes[edit.uri] = []);
    bucket.push({
      range: resolveRangeIndex(edit.uri, options.primaryUri, index, options.resolveIndex).rangeAt(
        edit.start,
        edit.end
      ),
      newText: edit.newText,
    });
  }
  const action: LspCodeAction = {
    title: fix.title,
    kind: "quickfix",
    diagnostics: [toLspDiagnostic(diag, index, options)],
    edit: { changes },
  };
  if (fix.preferred) action.isPreferred = true;
  return action;
}

function isWordChar(ch: string): boolean {
  return /[A-Za-z0-9_]/.test(ch);
}

function wordAt(text: string, offset: number): { word: string; start: number; end: number } | undefined {
  let start = offset;
  let end = offset;
  while (start > 0 && isWordChar(text.charAt(start - 1))) start--;
  while (end < text.length && isWordChar(text.charAt(end))) end++;
  if (start === end) return undefined;
  return { word: text.slice(start, end), start, end };
}

export class LspServer {
  private readonly documents = new Map<string, { text: string; version: number }>();
  private revision = 1;
  private shutdownRequested = false;

  public constructor(
    private readonly transport: LspTransport,
    private readonly options: LspServerOptions = {}
  ) {}

  public listen(): void {
    this.transport.onMessage((message) => {
      void this.handleMessage(message);
    });
  }

  public getDocument(uri: string): { text: string; version: number } | undefined {
    return this.documents.get(uri);
  }

  public async handleMessage(message: unknown): Promise<void> {
    if (typeof message !== "object" || message === null) return;
    const msg = message as { id?: number | string; method?: string; params?: unknown };
    if (typeof msg.method !== "string") return;

    const hasId = msg.id !== undefined && msg.id !== null;

    if (msg.method === "exit") {
      this.options.onExit?.(this.shutdownRequested ? 0 : 1);
      return;
    }

    try {
      const result = await this.dispatch(msg.method, msg.params);
      if (hasId) {
        this.transport.send({ jsonrpc: "2.0", id: msg.id, result: result ?? null });
      }
    } catch (error) {
      if (error instanceof LspMethodError) {
        if (hasId) {
          this.transport.send({
            jsonrpc: "2.0",
            id: msg.id,
            error: { code: error.code, message: error.message },
          });
        }
        return;
      }
      if (hasId) {
        this.transport.send({
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32603, message: error instanceof Error ? error.message : String(error) },
        });
      }
    }
  }

  private async dispatch(method: string, params: unknown): Promise<unknown> {
    switch (method) {
      case "initialize":
        return {
          capabilities: {
            textDocumentSync: { openClose: true, change: 2, save: { includeText: true } },
            codeActionProvider: { codeActionKinds: ["quickfix"] },
            hoverProvider: true,
            completionProvider: {
              triggerCharacters: [".", "{", " ", "(", ":"],
              resolveProvider: false,
            },
            definitionProvider: true,
          },
          serverInfo: { name: LSP_SERVER_NAME, version: LSP_SERVER_VERSION },
        };
      case "initialized":
        return null;
      case "shutdown":
        this.shutdownRequested = true;
        return null;
      case "textDocument/didOpen":
        return this.onDidOpen(params);
      case "textDocument/didChange":
        return this.onDidChange(params);
      case "textDocument/didSave":
        return this.onDidSave(params);
      case "textDocument/didClose":
        return this.onDidClose(params);
      case "textDocument/codeAction":
        return this.onCodeAction(params);
      case "textDocument/hover":
        return this.onHover(params);
      case "textDocument/completion":
        return this.onCompletion(params);
      case "textDocument/definition":
        return this.onDefinition(params);
      case "$/cancelRequest":
      case "$/setTrace":
      case "workspace/didChangeConfiguration":
        return null;
      default:
        throw new LspMethodError(-32601, `Method not found: ${method}`);
    }
  }

  private publish(uri: string, version: number | undefined): void {
    const doc = this.documents.get(uri);
    if (!doc) return;
    const index = new LineIndex(doc.text);
    const { diagnostics } = computeDocumentDiagnostics({
      uri,
      text: doc.text,
      version: doc.version,
      projectRevision: this.revision,
    });
    const lsp = diagnostics.map((d) =>
      toLspDiagnostic(d, index, { primaryUri: uri, resolveIndex: this.resolveIndex() })
    );
    this.options.onPublishDiagnostics?.(uri, lsp, version);
    this.transport.send({
      jsonrpc: "2.0",
      method: "textDocument/publishDiagnostics",
      params: { uri, version, diagnostics: lsp },
    });
  }

  private onDidOpen(params: unknown): null {
    const p = params as { textDocument?: { uri?: string; text?: string; version?: number } };
    const td = p?.textDocument;
    if (td?.uri === undefined) return null;
    this.documents.set(td.uri, { text: td.text ?? "", version: td.version ?? 1 });
    this.publish(td.uri, td.version);
    return null;
  }

  private onDidChange(params: unknown): null {
    const p = params as {
      textDocument?: { uri?: string; version?: number };
      contentChanges?: Array<{ range?: LspRange; text: string }>;
    };
    const uri = p?.textDocument?.uri;
    if (uri === undefined) return null;
    const doc = this.documents.get(uri);
    if (!doc) return null;
    const changes = Array.isArray(p.contentChanges) ? p.contentChanges : [];
    doc.text = applyContentChanges(doc.text, changes);
    if (p.textDocument?.version !== undefined) doc.version = p.textDocument.version;
    this.publish(uri, p.textDocument?.version);
    return null;
  }

  private onDidSave(params: unknown): null {
    const p = params as { textDocument?: { uri?: string }; text?: string };
    const uri = p?.textDocument?.uri;
    if (uri === undefined) return null;
    const doc = this.documents.get(uri);
    if (doc && typeof p.text === "string") doc.text = p.text;
    this.publish(uri, doc?.version);
    return null;
  }

  private resolveIndex(): LineIndexResolver {
    return (relUri: string) => {
      const doc = this.documents.get(relUri);
      return doc ? new LineIndex(doc.text) : undefined;
    };
  }

  private onDidClose(params: unknown): null {
    const p = params as { textDocument?: { uri?: string } };
    const uri = p?.textDocument?.uri;
    if (uri === undefined) return null;
    this.documents.delete(uri);
    this.options.onPublishDiagnostics?.(uri, [], undefined);
    this.transport.send({
      jsonrpc: "2.0",
      method: "textDocument/publishDiagnostics",
      params: { uri, diagnostics: [] },
    });
    return null;
  }

  private onCodeAction(params: unknown): LspCodeAction[] | null {
    const p = params as {
      textDocument?: { uri?: string };
      range?: LspRange;
    };
    const uri = p?.textDocument?.uri;
    if (uri === undefined) return null;
    const doc = this.documents.get(uri);
    if (!doc) return null;

    const index = new LineIndex(doc.text);
    const { diagnostics } = computeDocumentDiagnostics({
      uri,
      text: doc.text,
      version: doc.version,
      projectRevision: this.revision,
    });

    const requested = p.range;
    const startOffset = requested ? index.offsetAt(requested.start) : 0;
    const endOffset = requested ? index.offsetAt(requested.end) : doc.text.length;

    const actions: LspCodeAction[] = [];
    for (const diag of diagnostics) {
      const dStart = diag.primary?.start ?? 0;
      const dEnd = diag.primary?.end ?? dStart;
      const overlaps = dStart <= endOffset && dEnd >= startOffset;
      if (!overlaps || !diag.fixes) continue;
      for (const fix of diag.fixes) {
        const action = toLspCodeAction(diag, fix, index, {
          primaryUri: uri,
          resolveIndex: this.resolveIndex(),
        });
        if (action) actions.push(action);
      }
    }
    return actions;
  }

  private onHover(params: unknown): LspHover | null {
    const p = params as { textDocument?: { uri?: string }; position?: LspPosition };
    const uri = p?.textDocument?.uri;
    if (uri === undefined || !p.position) return null;
    const doc = this.documents.get(uri);
    if (!doc) return null;

    const index = new LineIndex(doc.text);
    const offset = index.offsetAt(p.position);
    const found = wordAt(doc.text, offset);
    if (!found) return null;

    const { parseResult } = computeDocumentDiagnostics({
      uri,
      text: doc.text,
      version: doc.version,
      projectRevision: this.revision,
    });

    const range = index.rangeAt(found.start, found.end);
    const word = found.word;

    const state = parseResult.state?.find((s) => s.name === word);
    if (state) {
      return {
        contents: {
          kind: "markdown",
          value: `**state** \`${state.name}\`\n\nInitial value: \`${String(state.initialValue)}\``,
        },
        range,
      };
    }

    const element = NOVA_ELEMENT_CATALOG[word.toLowerCase()];
    if (element && word === word.toLowerCase()) {
      return {
        contents: {
          kind: "markdown",
          value: `**element** \`${word}\` → \`<${element.html}>\` (${
            element.void ? "void / no children" : "container"
          })`,
        },
        range,
      };
    }

    if (word === parseResult.componentName) {
      const props = (parseResult.props ?? []).map((prop) => `\`${prop.name}\``).join(", ") || "(none)";
      return {
        contents: {
          kind: "markdown",
          value: `**component** \`${word}\`\n\nProps: ${props}`,
        },
        range,
      };
    }

    if (KEYWORDS.includes(word)) {
      return {
        contents: { kind: "markdown", value: `**Nova keyword** \`${word}\`` },
        range,
      };
    }

    return null;
  }

  private onCompletion(params: unknown): { isIncomplete: boolean; items: LspCompletionItem[] } | null {
    const p = params as { textDocument?: { uri?: string } };
    const uri = p?.textDocument?.uri;
    if (uri === undefined) return null;
    const doc = this.documents.get(uri);
    if (!doc) return null;

    const items: LspCompletionItem[] = [];
    for (const [tag, spec] of Object.entries(NOVA_ELEMENT_CATALOG)) {
      items.push({
        label: tag,
        kind: 7,
        detail: `<${spec.html}>`,
        documentation: `Nova element \`${tag}\` → \`<${spec.html}>\`${spec.void ? " (void)" : ""}`,
      });
    }
    // The tag aliases (the easy-syntax shelf): what the user types (`btn`)
    // completes to the element it becomes (`button`).
    for (const [alias, target] of Object.entries(TAG_ALIASES)) {
      const level = /^h[1-5]$/.test(alias) && alias !== "h2" ? ` with \`level: "${alias[1]}"\`` : "";
      items.push({
        label: alias,
        kind: 7,
        detail: `alias → ${target}`,
        documentation: `Shorthand for \`${target}\`${level}.`,
      });
    }
    for (const keyword of KEYWORDS) {
      items.push({ label: keyword, kind: 14, detail: "keyword" });
    }
    for (const attr of COMMON_ATTRIBUTES) {
      items.push({ label: attr, kind: 10, detail: "attribute", insertText: `${attr}: ` });
    }
    for (const aria of ARIA_ATTRIBUTES) {
      items.push({ label: aria, kind: 10, detail: "aria attribute", insertText: `${aria}: ` });
    }

    const { parseResult } = computeDocumentDiagnostics({
      uri,
      text: doc.text,
      version: doc.version,
      projectRevision: this.revision,
    });
    for (const state of parseResult.state ?? []) {
      items.push({ label: state.name, kind: 6, detail: "state", documentation: "Component state variable" });
    }
    for (const prop of parseResult.props ?? []) {
      items.push({ label: prop.name, kind: 5, detail: "prop", documentation: "Component prop" });
    }

    return { isIncomplete: false, items };
  }

  private onDefinition(params: unknown): LspLocation | null {
    const p = params as { textDocument?: { uri?: string }; position?: LspPosition };
    const uri = p?.textDocument?.uri;
    if (uri === undefined || !p.position) return null;
    const doc = this.documents.get(uri);
    if (!doc) return null;

    const index = new LineIndex(doc.text);
    const offset = index.offsetAt(p.position);
    const found = wordAt(doc.text, offset);
    if (!found || !/^[A-Z]/.test(found.word)) return null;

    const match = new RegExp(`\\bcomponent\\s+${found.word}\\b`).exec(doc.text);
    if (!match) return null;
    const declStart = match.index;
    const nameStart = doc.text.indexOf(found.word, declStart);
    return { uri, range: index.rangeAt(nameStart, nameStart + found.word.length) };
  }
}

class LspMethodError extends Error {
  public constructor(public readonly code: number, message: string) {
    super(message);
    this.name = "LspMethodError";
  }
}

export function encodeMessage(message: unknown): string {
  const json = JSON.stringify(message);
  return `Content-Length: ${Buffer.byteLength(json, "utf8")}\r\n\r\n${json}`;
}

export interface ReadableLike {
  on(event: "data", listener: (chunk: Buffer | string) => void): unknown;
  removeListener?(event: "data", listener: (chunk: Buffer | string) => void): unknown;
}

export interface WritableLike {
  write(chunk: string | Buffer): boolean;
  on?(event: "error", listener: (error: Error) => void): unknown;
}

export class StreamTransport implements LspTransport {
  private buffer: Buffer = Buffer.alloc(0);
  private handler: ((message: unknown) => void) | undefined;
  private readonly listener: (chunk: Buffer | string) => void;

  public constructor(
    private readonly input: ReadableLike,
    private readonly output: WritableLike
  ) {
    this.listener = (chunk) => this.onData(chunk);
    this.input.on("data", this.listener);
  }

  public onMessage(handler: (message: unknown) => void): void {
    this.handler = handler;
  }

  public send(message: unknown): void {
    this.output.write(encodeMessage(message));
  }

  public dispose(): void {
    this.input.removeListener?.("data", this.listener);
  }

  private onData(chunk: Buffer | string): void {
    const incoming = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
    this.buffer = Buffer.concat([this.buffer, incoming]);
    while (this.readOne()) {
      // keep draining
    }
  }

  private readOne(): boolean {
    const headerEnd = this.buffer.indexOf("\r\n\r\n");
    if (headerEnd === -1) return false;
    const header = this.buffer.subarray(0, headerEnd).toString("utf8");
    // Anchored per-line match so a stray "Content-Length" mention inside a
    // header value (or a later re-sent real header) cannot hijack the parse.
    const match = /^Content-Length:\s*(\d+)\s*$/im.exec(header);
    if (!match) {
      this.buffer = this.buffer.subarray(headerEnd + 4);
      return true;
    }
    const length = Number(match[1]);
    const bodyStart = headerEnd + 4;
    if (this.buffer.length < bodyStart + length) return false;
    const body = this.buffer.subarray(bodyStart, bodyStart + length).toString("utf8");
    this.buffer = this.buffer.subarray(bodyStart + length);
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      return true;
    }
    this.handler?.(parsed);
    return true;
  }
}

export class MemoryTransport implements LspTransport {
  private handler: ((message: unknown) => void) | undefined;
  public readonly sent: unknown[] = [];

  public onMessage(handler: (message: unknown) => void): void {
    this.handler = handler;
  }

  public send(message: unknown): void {
    this.sent.push(message);
  }

  public async receive(message: unknown): Promise<void> {
    this.handler?.(message);
    await new Promise((resolve) => setTimeout(resolve, 0));
  }

  public lastNotifications(method: string): unknown[] {
    return this.sent.filter(
      (m) => typeof m === "object" && m !== null && (m as { method?: string }).method === method
    );
  }
}

export function runLspServer(
  input: ReadableLike = process.stdin,
  output: WritableLike = process.stdout,
  options: LspServerOptions = {}
): LspServer {
  const transport = new StreamTransport(input, output);
  const server = new LspServer(transport, {
    onExit: options.onExit ?? ((code) => process.exit(code)),
    onPublishDiagnostics: options.onPublishDiagnostics,
  });
  server.listen();
  return server;
}
