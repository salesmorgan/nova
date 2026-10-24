/**
 * Nova MCP server (stdio JSON-RPC) — F-71.
 *
 * Dependency-light by design: the wire protocol is implemented with Node
 * built-ins only, like the language server. It reuses the machinery Nova
 * already has — the diagnostics contract (`@nova/diagnostics`), the pipeline
 * (`@nova/web-engine`) and the parser (`@nova/language`) — so an agent can
 * debug and repair a Nova project without inventing a second protocol.
 *
 * Two eras of the protocol are served:
 *  - **Legacy** (through `2025-11-25` and earlier): the `initialize`
 *    handshake. The client asks for a version; the server answers with that
 *    version when it supports it and with its own newest otherwise.
 *  - **Modern** (`2026-07-28`): every request carries the protocol version in
 *    `params._meta`, `server/discover` reports what the server supports, and
 *    results carry `resultType: "complete"`.
 *
 * Every file the tools touch is confined to the project root, and every write
 * goes through the transaction journal, so an agent's edit is recoverable.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import {
  ProjectPipeline,
  applyFix,
  assertPathInside,
  findNovaFiles,
  undoFix,
  writeFileTransactional,
} from "@nova/web-engine";
import type { ApplyFixResult } from "@nova/web-engine";
import {
  computeTextHash,
  getDiagnosticCodeInfo,
  resolveDiagnosticCode,
  validateTextEdits,
} from "@nova/diagnostics";
import type { CodeAction, Diagnostic } from "@nova/diagnostics";
import { Tokenizer, Parser } from "@nova/language";

export const MCP_SERVER_NAME = "nova-mcp-server";
export const MCP_SERVER_VERSION = "0.1.0";

/**
 * The legacy (handshake) revisions the server answers. Every revision up to
 * `2025-11-25` uses the `initialize` handshake, and the server answers the
 * version the client asked for when it is one of these.
 */
export const MCP_LEGACY_PROTOCOL_VERSIONS = [
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
] as const;
/** The modern (per-request `_meta`) revision the server answers. */
export const MCP_MODERN_PROTOCOL_VERSION = "2026-07-28";
/** Every revision the server can serve, newest first. */
export const MCP_SUPPORTED_PROTOCOL_VERSIONS: readonly string[] = [
  MCP_MODERN_PROTOCOL_VERSION,
  ...MCP_LEGACY_PROTOCOL_VERSIONS,
];

/** The revision the server falls back to for a legacy client. */
const DEFAULT_LEGACY_PROTOCOL_VERSION: string = MCP_LEGACY_PROTOCOL_VERSIONS[0];

const MAX_SOURCE_BYTES = 512 * 1024;
const MAX_SEARCH_MATCHES = 200;
const MAX_LISTED_FIXES = 100;

export interface McpToolDefinition {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface McpTextContent {
  type: "text";
  text: string;
}

export interface McpToolResult {
  content: McpTextContent[];
  isError?: boolean;
  structuredContent?: unknown;
}

export interface McpTransport {
  onMessage(handler: (message: unknown) => void): void;
  send(message: unknown): void;
}

export interface McpServerOptions {
  /** The project the tools operate on. Defaults to the process cwd. */
  projectDir?: string;
  onExit?: (code: number) => void;
}

/** The tool catalogue, in a deterministic order. */
export function mcpToolDefinitions(): McpToolDefinition[] {
  return [
    {
      name: "nova_diagnose",
      title: "Diagnose a Nova project",
      description:
        "The diagnostics of the Nova project, or of one file when a path is given. Every finding carries its code, severity, location and the quick fixes that are available for it.",
      inputSchema: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: "A project-relative path (e.g. 'src/index.nv'). Omit it for the whole project.",
          },
        },
      },
    },
    {
      name: "nova_explain",
      title: "Explain a Nova diagnostic code",
      description:
        "What a diagnostic code means and how to fix it: the title, the summary, the recommended remedy and the default severity.",
      inputSchema: {
        type: "object",
        properties: {
          code: {
            type: "string",
            description: "The diagnostic code (e.g. 'NOVA-LANG-1003').",
          },
        },
        required: ["code"],
      },
    },
    {
      name: "nova_fix",
      title: "List or apply the quick fixes",
      description:
        "The quick fixes the project offers, or applies them when 'apply' is true. Only safe fixes are applied unless 'includeReview' is set.",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string", description: "Limit the fixes to one project-relative file." },
          code: { type: "string", description: "Only consider the fixes of this diagnostic code." },
          apply: { type: "boolean", description: "Apply the fixes (default false: only list them)." },
          includeReview: { type: "boolean", description: "Also apply the review-risk fixes." },
        },
      },
    },
    {
      name: "nova_read_source",
      title: "Read a Nova source file",
      description: "The contents of one project file, with its path and line count.",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string", description: "The project-relative path of the file to read." },
        },
        required: ["path"],
      },
    },
    {
      name: "nova_search",
      title: "Search the Nova project",
      description: "Every place a literal text occurs in the project's .nv sources, with the file and the line.",
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", description: "The literal text to look for." },
          path: { type: "string", description: "Limit the search to one project-relative file." },
        },
        required: ["query"],
      },
    },
    {
      name: "nova_apply_edit",
      title: "Apply an edit to a Nova source file",
      description:
        "Apply character-offset edits to one project file. The write is atomic and journaled, and the inverse edits come back so the change can be undone.",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string", description: "The project-relative path of the file to edit." },
          edits: {
            type: "array",
            description: "The edits to apply. Offsets are character offsets into the file.",
            items: {
              type: "object",
              properties: {
                start: { type: "number", description: "The start offset (inclusive)." },
                end: { type: "number", description: "The end offset (exclusive)." },
                newText: { type: "string", description: "The text that replaces the range." },
              },
              required: ["start", "end", "newText"],
            },
          },
          expectedTextHash: {
            type: "string",
            description: "The hash of the file the edit was prepared against. The edit is refused when the file changed.",
          },
        },
        required: ["path", "edits"],
      },
    },
    {
      name: "nova_undo",
      title: "Undo an edit in a Nova source file",
      description:
        "Restore a file with the inverse edits that nova_apply_edit returned. The write is atomic and journaled too.",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string", description: "The project-relative path of the file to restore." },
          inverse: {
            type: "array",
            description: "The inverse edits nova_apply_edit returned.",
            items: {
              type: "object",
              properties: {
                start: { type: "number" },
                end: { type: "number" },
                newText: { type: "string" },
              },
              required: ["start", "end", "newText"],
            },
          },
        },
        required: ["path", "inverse"],
      },
    },
  ];
}

function textResult(value: unknown): McpToolResult {
  const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  return { content: [{ type: "text", text }] };
}

function errorResult(message: string): McpToolResult {
  return { content: [{ type: "text", text: message }], isError: true };
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function asBoolean(value: unknown): boolean {
  return value === true;
}

/** 1-based line and column of a character offset. */
function positionAt(text: string, offset: number): { line: number; column: number } {
  const clamped = Math.max(0, Math.min(offset, text.length));
  let line = 1;
  let lineStart = 0;
  for (let i = 0; i < clamped; i++) {
    if (text.charCodeAt(i) === 10) {
      line++;
      lineStart = i + 1;
    }
  }
  return { line, column: clamped - lineStart + 1 };
}

export class McpServer {
  private readonly projectDir: string;
  private readonly tools = mcpToolDefinitions();
  /** The legacy version the client negotiated, when it used the handshake. */
  private legacyVersion: string | undefined;

  public constructor(
    private readonly transport: McpTransport,
    options: McpServerOptions = {}
  ) {
    this.projectDir = path.resolve(options.projectDir ?? process.cwd());
  }

  public listen(): void {
    this.transport.onMessage((message) => {
      void this.handleMessage(message);
    });
  }

  public getProjectDir(): string {
    return this.projectDir;
  }

  public async handleMessage(message: unknown): Promise<void> {
    if (typeof message !== "object" || message === null) return;
    const msg = message as { id?: number | string | null; method?: string; params?: unknown };
    if (typeof msg.method !== "string") return;

    const hasId = msg.id !== undefined && msg.id !== null;

    try {
      const { result, error } = await this.dispatch(msg.method, msg.params);
      if (!hasId) return;
      if (error !== undefined) {
        this.transport.send({ jsonrpc: "2.0", id: msg.id, error });
        return;
      }
      this.transport.send({ jsonrpc: "2.0", id: msg.id, result: result ?? null });
    } catch (err) {
      if (!hasId) return;
      this.transport.send({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
      });
    }
  }

  /**
   * The protocol revision a request is served under. A request that carries
   * the modern per-request `_meta` is served statelessly; anything else
   * follows the legacy handshake the session negotiated.
   */
  private requestVersion(params: unknown): { modern: boolean; version?: string } {
    const meta = asRecord(asRecord(params)._meta);
    const declared = asString(meta["io.modelcontextprotocol/protocolVersion"]);
    if (declared !== undefined && declared !== "") {
      return { modern: declared === MCP_MODERN_PROTOCOL_VERSION, version: declared };
    }
    return { modern: false, version: this.legacyVersion };
  }

  private async dispatch(
    method: string,
    params: unknown
  ): Promise<{ result?: unknown; error?: { code: number; message: string; data?: unknown } }> {
    if (method === "initialize") {
      const requested = asString(asRecord(params).protocolVersion);
      const version =
        requested !== undefined && (MCP_LEGACY_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
          ? requested
          : DEFAULT_LEGACY_PROTOCOL_VERSION;
      this.legacyVersion = version;
      return {
        result: {
          protocolVersion: version,
          capabilities: { tools: {} },
          serverInfo: { name: MCP_SERVER_NAME, version: MCP_SERVER_VERSION },
          instructions: MCP_INSTRUCTIONS,
        },
      };
    }

    if (method === "server/discover") {
      return {
        result: {
          resultType: "complete",
          supportedVersions: [...MCP_SUPPORTED_PROTOCOL_VERSIONS],
          capabilities: { tools: {} },
          _meta: {
            "io.modelcontextprotocol/serverInfo": {
              name: MCP_SERVER_NAME,
              version: MCP_SERVER_VERSION,
            },
          },
          instructions: MCP_INSTRUCTIONS,
        },
      };
    }

    if (method === "notifications/initialized" || method === "notifications/cancelled") {
      return { result: null };
    }

    if (method === "ping") {
      return { result: {} };
    }

    const { modern, version } = this.requestVersion(params);
    if (version !== undefined && !MCP_SUPPORTED_PROTOCOL_VERSIONS.includes(version)) {
      return {
        error: {
          code: -32022,
          message: "Unsupported protocol version",
          data: { supported: [...MCP_SUPPORTED_PROTOCOL_VERSIONS], requested: version },
        },
      };
    }

    if (method === "tools/list") {
      const tools = this.tools.map((tool) => ({
        name: tool.name,
        ...(modern ? { title: tool.title } : {}),
        description: tool.description,
        inputSchema: tool.inputSchema,
      }));
      return { result: modern ? { resultType: "complete", tools } : { tools } };
    }

    if (method === "tools/call") {
      const p = asRecord(params);
      const name = asString(p.name);
      const args = asRecord(p.arguments);
      if (name === undefined || name === "") {
        return { error: { code: -32602, message: "Invalid params: a tool name is required." } };
      }
      const tool = this.tools.find((t) => t.name === name);
      if (tool === undefined) {
        return { error: { code: -32602, message: `Unknown tool: ${name}` } };
      }
      const result = await this.callTool(name, args);
      return { result: modern ? { resultType: "complete", ...result } : result };
    }

    return { error: { code: -32601, message: `Method not found: ${method}` } };
  }

  private async callTool(name: string, args: Record<string, unknown>): Promise<McpToolResult> {
    switch (name) {
      case "nova_diagnose":
        return this.diagnose(args);
      case "nova_explain":
        return this.explain(args);
      case "nova_fix":
        return this.fix(args);
      case "nova_read_source":
        return this.readSource(args);
      case "nova_search":
        return this.search(args);
      case "nova_apply_edit":
        return this.applyEdit(args);
      case "nova_undo":
        return this.undo(args);
      default:
        return errorResult(`Unknown tool: ${name}`);
    }
  }

  // ------------------------------------------------------------------
  // The tools
  // ------------------------------------------------------------------

  private diagnose(args: Record<string, unknown>): McpToolResult {
    const wanted = asString(args.path);
    let result;
    try {
      result = ProjectPipeline.check(this.projectDir);
    } catch (err) {
      return errorResult(`The project could not be checked: ${String(err)}`);
    }
    if (!result.manifest) {
      const detail = result.diagnostics[0]
        ? `${result.diagnostics[0].code}: ${result.diagnostics[0].message}`
        : "nova.project.json is missing or invalid";
      return errorResult(`Error: ${detail}`);
    }

    const filter = wanted !== undefined ? this.relativePath(wanted) : undefined;
    const diagnostics = result.diagnostics.filter((diag) => {
      if (filter === undefined) return true;
      const uri = diag.primary?.uri ?? "";
      return uri === "" || uri === filter || uri === wanted;
    });

    return textResult({
      project: result.manifest.name,
      filesScanned: result.scannedFiles.length,
      counts: countBySeverity(diagnostics),
      diagnostics: diagnostics.map((diag) => this.describeDiagnostic(diag)),
    });
  }

  private describeDiagnostic(diag: Diagnostic): Record<string, unknown> {
    const uri = diag.primary?.uri ?? "";
    const location = this.locationOf(uri, diag.primary?.start ?? 0, diag.primary?.end ?? 0);
    return {
      code: diag.code,
      severity: diag.severity,
      impact: diag.impact,
      title: diag.title,
      message: diag.message,
      file: uri,
      ...location,
      fixes: (diag.fixes ?? []).map((fix) => ({
        id: fix.id,
        title: fix.title,
        risk: fix.risk,
        preferred: fix.preferred === true,
      })),
    };
  }

  private locationOf(uri: string, start: number, end: number): Record<string, unknown> {
    if (uri === "") return {};
    const source = this.readIfInside(uri);
    if (source === undefined) return {};
    const from = positionAt(source, start);
    const to = positionAt(source, end);
    return { line: from.line, column: from.column, endLine: to.line, endColumn: to.column };
  }

  private explain(args: Record<string, unknown>): McpToolResult {
    const raw = asString(args.code);
    if (raw === undefined || raw.trim() === "") {
      return errorResult("A diagnostic code is required.");
    }
    const code = resolveDiagnosticCode(raw.trim());
    if (code === undefined) {
      return errorResult(
        `Unknown diagnostic code '${raw}'. Run 'nova explain --list' to see every code.`
      );
    }
    const info = getDiagnosticCodeInfo(code);
    if (info === undefined) {
      return errorResult(`Unknown diagnostic code '${raw}'.`);
    }
    return textResult({
      code: info.code,
      title: info.title,
      summary: info.summary,
      remedy: info.remedy,
      area: info.area,
      areaName: info.areaName,
      defaultSeverity: info.defaultSeverity,
      recovery: info.recovery,
      ...(info.status !== undefined ? { status: info.status } : {}),
    });
  }

  private fix(args: Record<string, unknown>): McpToolResult {
    const wantedPath = asString(args.path);
    const wantedCode = asString(args.code);
    const shouldApply = asBoolean(args.apply);
    const includeReview = asBoolean(args.includeReview);

    let result;
    try {
      result = ProjectPipeline.check(this.projectDir);
    } catch (err) {
      return errorResult(`The project could not be checked: ${String(err)}`);
    }
    if (!result.manifest) {
      return errorResult("Error: nova.project.json is missing or invalid.");
    }

    const filterUris = this.filterUris(wantedPath);
    let codeFilter: string | undefined;
    if (wantedCode !== undefined && wantedCode.trim() !== "") {
      const resolved = resolveDiagnosticCode(wantedCode.trim());
      if (resolved === undefined) {
        return errorResult(`Unknown diagnostic code '${wantedCode}'.`);
      }
      codeFilter = resolved;
    }

    const candidates = this.collectFixCandidates(filterUris, codeFilter, includeReview);

    const listed = candidates.slice(0, MAX_LISTED_FIXES).map(({ uri, code, action }) => ({
      file: uri,
      code,
      id: action.id,
      title: action.title,
      risk: action.risk,
      preferred: action.preferred === true,
    }));

    if (!shouldApply) {
      return textResult({ applied: [], available: listed, totalAvailable: candidates.length });
    }

    // One fix at a time, and the project is checked again after each one: the
    // edits of a fix are offsets into the file as it was when it was prepared,
    // so applying another fix to the same file without a re-check would write
    // at the wrong offsets. A fix that does not clear its diagnostic is not
    // applied twice.
    const applied: Record<string, unknown>[] = [];
    const appliedKeys = new Set<string>();
    let remaining = candidates.slice();
    for (let pass = 0; pass < MAX_LISTED_FIXES && remaining.length > 0; pass++) {
      const candidate = remaining[0];
      remaining = remaining.slice(1);
      if (candidate.uri === "") continue;
      const key = `${candidate.uri}|${candidate.code}|${candidate.action.id}`;
      if (appliedKeys.has(key)) break;
      const outcome = this.applyCandidate(candidate.uri, candidate.action);
      if (!outcome.ok) break;
      appliedKeys.add(key);
      applied.push({
        file: candidate.uri,
        code: candidate.code,
        id: candidate.action.id,
        title: candidate.action.title,
        transactionId: outcome.transactionId,
      });
      if (applied.length >= MAX_LISTED_FIXES) break;
      // The next fix must be prepared against the file as it is now.
      remaining = this.collectFixCandidates(filterUris, codeFilter, includeReview);
    }

    return textResult({ applied, available: listed, totalAvailable: candidates.length });
  }

  /** The uris a path filter accepts, or undefined when every file matches. */
  private filterUris(wantedPath: string | undefined): Set<string> | undefined {
    if (wantedPath === undefined) return undefined;
    const uris = new Set<string>();
    const relative = this.relativePath(wantedPath);
    if (relative !== undefined) uris.add(relative);
    uris.add(wantedPath);
    return uris;
  }

  /** The quick fixes the project offers for the given filters. */
  private collectFixCandidates(
    filterUris: Set<string> | undefined,
    codeFilter: string | undefined,
    includeReview: boolean
  ): { uri: string; code: string; action: CodeAction }[] {
    let result;
    try {
      result = ProjectPipeline.check(this.projectDir);
    } catch {
      return [];
    }
    const candidates: { uri: string; code: string; action: CodeAction }[] = [];
    for (const diag of result.diagnostics) {
      if (codeFilter !== undefined && diag.code !== codeFilter) continue;
      const uri = diag.primary?.uri ?? "";
      if (filterUris !== undefined && !filterUris.has(uri)) continue;
      for (const fix of diag.fixes ?? []) {
        if (fix.applicability === "manual" || fix.kind === "open-help") continue;
        if (!Array.isArray(fix.edits) || fix.edits.length === 0) continue;
        if (fix.risk !== "safe" && !(includeReview && fix.risk === "review")) continue;
        candidates.push({ uri, code: diag.code, action: fix });
      }
    }
    return candidates;
  }

  private applyCandidate(uri: string, action: CodeAction): ApplyFixResult {
    try {
      return applyFix({ projectDir: this.projectDir, uri, action });
    } catch (err) {
      return { ok: false, reason: "invalid-target", message: String(err) };
    }
  }

  private readSource(args: Record<string, unknown>): McpToolResult {
    const wanted = asString(args.path);
    if (wanted === undefined || wanted.trim() === "") {
      return errorResult("A path is required.");
    }
    const source = this.readIfInside(wanted);
    if (source === undefined) {
      return errorResult(`The file '${wanted}' is not inside the project.`);
    }
    return textResult({
      path: this.relativePath(wanted) ?? wanted,
      bytes: Buffer.byteLength(source, "utf-8"),
      lines: source.split("\n").length,
      text: source,
    });
  }

  private search(args: Record<string, unknown>): McpToolResult {
    const query = asString(args.query);
    if (query === undefined || query === "") {
      return errorResult("A query is required.");
    }
    const wantedPath = asString(args.path);
    let files: string[];
    if (wantedPath !== undefined) {
      const source = this.readIfInside(wantedPath);
      if (source === undefined) {
        return errorResult(`The file '${wantedPath}' is not inside the project.`);
      }
      files = [this.absolutePath(wantedPath)];
    } else {
      try {
        files = findNovaFiles(this.projectDir, this.projectDir);
      } catch (err) {
        return errorResult(`The project could not be scanned: ${String(err)}`);
      }
    }

    const matches: Record<string, unknown>[] = [];
    let truncated = false;
    for (const file of files) {
      let source: string;
      try {
        source = fs.readFileSync(file, "utf-8");
      } catch {
        continue;
      }
      const lines = source.split("\n");
      for (let i = 0; i < lines.length; i++) {
        const column = lines[i].indexOf(query);
        if (column === -1) continue;
        if (matches.length >= MAX_SEARCH_MATCHES) {
          truncated = true;
          break;
        }
        matches.push({
          file: this.relativePath(file) ?? file,
          line: i + 1,
          column: column + 1,
          text: lines[i].trim().slice(0, 200),
        });
      }
      if (truncated) break;
    }

    return textResult({ query, matches, truncated, filesSearched: files.length });
  }

  private applyEdit(args: Record<string, unknown>): McpToolResult {
    const wanted = asString(args.path);
    if (wanted === undefined || wanted.trim() === "") {
      return errorResult("A path is required.");
    }
    const rawEdits = args.edits;
    if (!Array.isArray(rawEdits) || rawEdits.length === 0) {
      return errorResult("At least one edit is required.");
    }
    const source = this.readIfInside(wanted);
    if (source === undefined) {
      return errorResult(`The file '${wanted}' is not inside the project.`);
    }

    const hash = computeTextHash(source);
    const expected = asString(args.expectedTextHash);
    if (expected !== undefined && expected !== "" && expected !== hash) {
      return errorResult(
        `The file changed since the edit was prepared (expected hash ${expected}, the file is ${hash}).`
      );
    }

    const uri = this.relativePath(wanted) ?? wanted;
    const edits = rawEdits.map((raw) => {
      const edit = asRecord(raw);
      return {
        uri,
        start: Number(edit.start),
        end: Number(edit.end),
        newText: typeof edit.newText === "string" ? edit.newText : "",
      };
    });
    for (const edit of edits) {
      if (!Number.isInteger(edit.start) || !Number.isInteger(edit.end)) {
        return errorResult("Every edit needs integer 'start' and 'end' offsets.");
      }
    }
    const validation = validateTextEdits(edits, source.length);
    if (!validation.ok) {
      return errorResult(`The edits were refused: ${validation.message}`);
    }

    const action: CodeAction = {
      id: "mcp-edit",
      title: "MCP edit",
      kind: "refactor",
      risk: "safe",
      applicability: "exact",
      edits,
    };

    const outcome = this.applyCandidate(uri, action);
    if (!outcome.ok) {
      return errorResult(`The edit was refused: ${outcome.message}`);
    }
    return textResult({
      path: uri,
      applied: true,
      transactionId: outcome.transactionId,
      textHash: computeTextHash(outcome.after),
      inverse: outcome.inverse.map((edit) => ({
        start: edit.start,
        end: edit.end,
        newText: edit.newText,
      })),
    });
  }

  private undo(args: Record<string, unknown>): McpToolResult {
    const wanted = asString(args.path);
    if (wanted === undefined || wanted.trim() === "") {
      return errorResult("A path is required.");
    }
    const rawInverse = args.inverse;
    if (!Array.isArray(rawInverse) || rawInverse.length === 0) {
      return errorResult("The inverse edits are required.");
    }
    const inverse = rawInverse.map((raw) => {
      const edit = asRecord(raw);
      return {
        uri: this.relativePath(wanted) ?? wanted,
        start: Number(edit.start),
        end: Number(edit.end),
        newText: typeof edit.newText === "string" ? edit.newText : "",
      };
    });

    let outcome: ApplyFixResult;
    try {
      outcome = undoFix(this.projectDir, this.relativePath(wanted) ?? wanted, inverse);
    } catch (err) {
      return errorResult(`The undo was refused: ${String(err)}`);
    }
    if (!outcome.ok) {
      return errorResult(`The undo was refused: ${outcome.message}`);
    }
    return textResult({
      path: this.relativePath(wanted) ?? wanted,
      undone: true,
      transactionId: outcome.transactionId,
      textHash: computeTextHash(outcome.after),
    });
  }

  // ------------------------------------------------------------------
  // The files
  // ------------------------------------------------------------------

  /** The project-relative path of a target, or undefined when it is outside. */
  private relativePath(target: string): string | undefined {
    try {
      const absolute = assertPathInside(this.projectDir, path.resolve(this.projectDir, target), "Target");
      return path.relative(this.projectDir, absolute).replace(/\\/g, "/");
    } catch {
      return undefined;
    }
  }

  private absolutePath(target: string): string {
    return assertPathInside(this.projectDir, path.resolve(this.projectDir, target), "Target");
  }

  /** The contents of a project file, or undefined when it is not readable. */
  private readIfInside(target: string): string | undefined {
    let absolute: string;
    try {
      absolute = this.absolutePath(target);
    } catch {
      return undefined;
    }
    if (!fs.existsSync(absolute) || !fs.statSync(absolute).isFile()) return undefined;
    const stat = fs.statSync(absolute);
    if (stat.size > MAX_SOURCE_BYTES) return undefined;
    try {
      return fs.readFileSync(absolute, "utf-8");
    } catch {
      return undefined;
    }
  }
}

export const MCP_INSTRUCTIONS =
  "Nova tools for a Nova project: diagnose it, read and search the sources, " +
  "apply the quick fixes and edit a file. Every path is project-relative, " +
  "every write is journaled and nova_apply_edit returns the inverse edits, " +
  "so a change can be undone with nova_undo.";

function countBySeverity(diagnostics: readonly Diagnostic[]): Record<string, number> {
  const counts: Record<string, number> = { error: 0, warning: 0, info: 0, hint: 0, total: diagnostics.length };
  for (const diag of diagnostics) {
    if (counts[diag.severity] !== undefined) counts[diag.severity]++;
  }
  return counts;
}

/**
 * The MCP stdio transport: one JSON-RPC message per line, in both
 * directions. (The language server uses the LSP `Content-Length` framing;
 * MCP does not.)
 */
export class McpStdioTransport implements McpTransport {
  private buffer = "";
  private handler: ((message: unknown) => void) | undefined;

  public constructor(
    private readonly input: NodeJS.ReadableStream,
    private readonly output: NodeJS.WritableStream
  ) {
    this.input.setEncoding("utf-8");
    this.input.on("data", (chunk: string) => this.onData(chunk));
  }

  public onMessage(handler: (message: unknown) => void): void {
    this.handler = handler;
  }

  public send(message: unknown): void {
    this.output.write(JSON.stringify(message) + "\n");
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    let index = this.buffer.indexOf("\n");
    while (index !== -1) {
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      if (line !== "") {
        try {
          this.handler?.(JSON.parse(line));
        } catch {
          // A malformed line is ignored: the client may have written a log.
        }
      }
      index = this.buffer.indexOf("\n");
    }
  }
}

/** An in-memory transport, for the tests. */
export class McpMemoryTransport implements McpTransport {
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

  public response(id: number | string): any {
    const found = this.sent.find((m) => (m as { id?: unknown }).id === id);
    return found;
  }
}

export function runMcpServer(
  input: NodeJS.ReadableStream = process.stdin,
  output: NodeJS.WritableStream = process.stdout,
  options: McpServerOptions = {}
): McpServer {
  const transport = new McpStdioTransport(input, output);
  const server = new McpServer(transport, options);
  server.listen();
  return server;
}

/** Parse a project file and return its parse diagnostics (a helper for tests). */
export function parseProjectSource(source: string, uri: string): Diagnostic[] {
  const tokens = new Tokenizer(source).tokenize();
  const parser = new Parser(tokens, uri, 1, 1);
  return parser.parse().diagnostics;
}

/** Write a file through the transaction journal (exported for the tests). */
export function writeProjectFile(projectDir: string, target: string, content: string): string {
  return writeFileTransactional(projectDir, path.resolve(projectDir, target), content);
}
