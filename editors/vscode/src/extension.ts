/**
 * Nova VS Code extension entry point (GAP-DIAG-03).
 *
 * Spawns `nova lsp` and bridges it to the editor: diagnostics, quick fixes,
 * hover, completion and go-to-definition for `.nv` files.
 */

import * as vscode from "vscode";
import { spawn, type ChildProcess } from "child_process";
import {
  LspClient,
  MessageBuffer,
  encodeMessage,
  type ClientTransport,
  type JsonRpcMessage,
  type NovaCodeAction,
  type NovaDiagnostic,
  type NovaWorkspaceEdit,
} from "./protocol";

class ProcessTransport implements ClientTransport {
  private readonly buffer = new MessageBuffer();

  public constructor(private readonly child: ChildProcess) {}

  public send(message: unknown): void {
    this.child.stdin?.write(encodeMessage(message));
  }

  public onMessage(handler: (message: JsonRpcMessage) => void): void {
    this.child.stdout?.on("data", (chunk: Buffer) => {
      for (const message of this.buffer.push(chunk)) handler(message);
    });
  }

  public onClose(handler: (code: number | null) => void): void {
    this.child.on("exit", (code) => handler(code));
  }
}

function toRange(range: { start: { line: number; character: number }; end: { line: number; character: number } }): any {
  return new vscode.Range(
    new vscode.Position(range.start.line, range.start.character),
    new vscode.Position(range.end.line, range.end.character)
  );
}

function toDiagnostic(diag: NovaDiagnostic): any {
  // LSP severity is 1-based (Error=1..Hint=4); VS Code is 0-based (Error=0..Hint=3).
  const severity = Math.max(0, Math.min(3, (diag.severity ?? 3) - 1));
  const result = new vscode.Diagnostic(toRange(diag.range), diag.message, severity);
  result.source = diag.source ?? "nova";
  result.code = diag.code;
  if (diag.tags) {
    result.tags = diag.tags.map((tag) => (tag === 2 ? vscode.DiagnosticTag.Deprecated : vscode.DiagnosticTag.Unnecessary));
  }
  if (diag.relatedInformation) {
    result.relatedInformation = diag.relatedInformation.map(
      (info: any) => new vscode.DiagnosticRelatedInformation(
        new vscode.Location(vscode.Uri.parse(info.location.uri), toRange(info.location.range)),
        info.message
      )
    );
  }
  return result;
}

function toWorkspaceEdit(edit: NovaWorkspaceEdit | undefined): any {
  if (!edit) return undefined;
  const workspaceEdit = new vscode.WorkspaceEdit();
  for (const [uri, edits] of Object.entries(edit.changes)) {
    for (const textEdit of edits) {
      workspaceEdit.replace(vscode.Uri.parse(uri), toRange(textEdit.range), textEdit.newText);
    }
  }
  return workspaceEdit;
}

function toPosition(position: any): { line: number; character: number } {
  return { line: position.line, character: position.character };
}

function studioUrl(): string {
  const config = vscode.workspace.getConfiguration("nova");
  const configured = config.get("studio.url");
  if (typeof configured === "string" && configured.length > 0) return configured;
  const port = config.get("dev.port") || 3000;
  return `http://localhost:${port}/__nova_studio`;
}

function registerStudioCommands(context: vscode.ExtensionContext): void {
  context.subscriptions.push(
    vscode.commands.registerCommand("nova.openStudio", async () => {
      const url = studioUrl();
      try {
        await vscode.commands.executeCommand("simpleBrowser.show", url);
      } catch {
        await vscode.env.openExternal(vscode.Uri.parse(url));
      }
    }),
    vscode.commands.registerCommand("nova.startDevServer", () => {
      const config = vscode.workspace.getConfiguration("nova");
      const port = config.get("dev.port") || 3000;
      const devCommand = config.get("dev.command") || "nova";
      const terminal = vscode.window.createTerminal("Nova Dev Server");
      terminal.show();
      terminal.sendText(`${devCommand} dev ${port}`);
    })
  );
}

export function activate(context: vscode.ExtensionContext): void {
  const config = vscode.workspace.getConfiguration("nova");
  registerStudioCommands(context);
  if (config.get("lsp.enabled") === false) return;

  const command: string = config.get("lsp.command") || "nova";
  const args: string[] = config.get("lsp.args") || ["lsp"];

  const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"] });
  const client = new LspClient(new ProcessTransport(child));
  const collection = vscode.languages.createDiagnosticCollection("nova");

  // A missing binary arrives as a spawn 'error' (ENOENT), not 'exit'.
  child.on("error", (error) => {
    client.dispose();
    void vscode.window.showWarningMessage(`Nova language server failed to launch (${command}): ${error.message}`);
  });
  // Killing the server later can raise EPIPE on a still-open stdin pipe.
  child.stdin?.on("error", () => {
    // ignore: the transport is dead either way
  });
  // Drain stderr so a chatty server can never block on a full pipe buffer.
  child.stderr?.on("data", () => {
    // discard
  });

  let ready = false;
  const openUris = new Set<string>();

  const openDocument = (document: any): void => {
    if (document.languageId !== "nova" || !ready || openUris.has(document.uri.toString())) return;
    // Only track the set once we can actually send didOpen; otherwise docs
    // opened before initialization are (re)sent by the ready loop below.
    openUris.add(document.uri.toString());
    client.didOpen(document.uri.toString(), "nova", document.version, document.getText());
  };

  const syncDocument = (document: any): void => {
    if (document.languageId !== "nova" || !ready) return;
    client.didChange(document.uri.toString(), document.version, [{ text: document.getText() }]);
  };

  client.onNotification("textDocument/publishDiagnostics", (params: any) => {
    const uri = vscode.Uri.parse(params.uri);
    collection.set(uri, (params.diagnostics ?? []).map(toDiagnostic));
  });

  context.subscriptions.push(
    collection,
    vscode.workspace.onDidOpenTextDocument(openDocument),
    vscode.workspace.onDidChangeTextDocument((event: any) => syncDocument(event.document)),
    vscode.workspace.onDidCloseTextDocument((document: any) => {
      if (document.languageId !== "nova") return;
      openUris.delete(document.uri.toString());
      if (ready) client.didClose(document.uri.toString());
      collection.delete(document.uri);
    })
  );

  context.subscriptions.push(
    vscode.languages.registerCodeActionsProvider(
      { language: "nova" },
      {
        provideCodeActions: async (document: any, range: any) => {
          try {
            const actions = await client.codeAction(document.uri.toString(), {
              start: toPosition(range.start),
              end: toPosition(range.end),
            });
            return (actions ?? []).map((action: NovaCodeAction) => {
              const codeAction = new vscode.CodeAction(action.title, vscode.CodeActionKind.QuickFix);
              codeAction.edit = toWorkspaceEdit(action.edit);
              if (action.isPreferred) codeAction.isPreferred = true;
              return codeAction;
            });
          } catch {
            return undefined;
          }
        },
      },
      vscode.CodeActionKind.QuickFix
    ),
    vscode.languages.registerHoverProvider(
      { language: "nova" },
      {
        provideHover: async (document: any, position: any) => {
          try {
            const hover = await client.hover(document.uri.toString(), toPosition(position));
            if (!hover) return undefined;
            const contents = new vscode.MarkdownString(hover.contents.value);
            return hover.range ? new vscode.Hover(contents, toRange(hover.range)) : new vscode.Hover(contents);
          } catch {
            return undefined;
          }
        },
      }
    ),
    vscode.languages.registerCompletionItemProvider(
      { language: "nova" },
      {
        provideCompletionItems: async (document: any, position: any) => {
          try {
            const result = await client.completion(document.uri.toString(), toPosition(position));
            return (result?.items ?? []).map((item: any) => {
              const completion = new vscode.CompletionItem(item.label, item.kind);
              if (item.detail) completion.detail = item.detail;
              if (item.documentation) completion.documentation = item.documentation;
              if (item.insertText) completion.insertText = item.insertText;
              return completion;
            });
          } catch {
            return undefined;
          }
        },
      }
    ),
    vscode.languages.registerDefinitionProvider(
      { language: "nova" },
      {
        provideDefinition: async (document: any, position: any) => {
          try {
            const location = await client.definition(document.uri.toString(), toPosition(position));
            if (!location) return undefined;
            return new vscode.Location(vscode.Uri.parse(location.uri), toRange(location.range));
          } catch {
            return undefined;
          }
        },
      }
    )
  );

  context.subscriptions.push({
    dispose: () => {
      try {
        client.exit();
      } catch {
        // ignore
      }
      child.kill();
      client.dispose();
    },
  });

  const rootUri = vscode.workspace.workspaceFolders?.[0]?.uri?.toString();
  client
    .initialize(rootUri)
    .then(() => {
      ready = true;
      client.initialized();
      for (const document of vscode.workspace.textDocuments) openDocument(document);
    })
    .catch((error: unknown) => {
      vscode.window.showWarningMessage(
        `Nova language server failed to start (${command}): ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    });
}

export function deactivate(): void {
  // Disposables registered on the extension context handle teardown.
}
