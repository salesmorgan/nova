/**
 * Minimal ambient declarations for the `vscode` extension host API.
 *
 * The extension is built offline (no `@types/vscode` in this repo), so this
 * shim declares only the surface `extension.ts` uses. The real types are
 * provided by VS Code at runtime.
 */
declare module "vscode" {
  export const version: string;
  export const workspace: any;
  export const window: any;
  export const languages: any;
  export const commands: any;
  export const env: any;
  export const Uri: any;
  export const Range: any;
  export const Position: any;
  export const Location: any;
  export const Diagnostic: any;
  export const DiagnosticSeverity: any;
  export const DiagnosticTag: any;
  export const DiagnosticRelatedInformation: any;
  export const CodeAction: any;
  export const CodeActionKind: any;
  export const WorkspaceEdit: any;
  export const CompletionItem: any;
  export const CompletionItemKind: any;
  export const MarkdownString: any;
  export const Hover: any;
  export const Disposable: any;
  export const EventEmitter: any;

  export interface ExtensionContext {
    subscriptions: any[];
    extensionPath: string;
    asAbsolutePath(relativePath: string): string;
  }

  export interface TextDocument {
    uri: any;
    fileName: string;
    languageId: string;
    version: number;
    getText(): string;
    positionAt(offset: number): any;
    offsetAt(position: any): number;
  }

  export interface TextDocumentChangeEvent {
    document: TextDocument;
    contentChanges: readonly any[];
  }
}
