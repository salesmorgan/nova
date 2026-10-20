import type { Diagnostic } from "@nova/diagnostics";
import type { ElementNode } from "@nova/project-model";
import { Tokenizer, Parser, collectAccessibilityDiagnostics } from "@nova/language";

/**
 * Options for `analyzeDocument` — the single, dependency-injectable analysis
 * core reused by the inline path, the worker entry, the DevServer scheduler
 * and the LSP server (GAP-RT-01 Phase B).
 */
export interface AnalyzeDocumentOptions {
  uri: string;
  text: string;
  version?: number;
  projectRevision?: number;
  /** Accessibility diagnostics are appended by default. */
  includeA11y?: boolean;
}

export interface AnalysisResult {
  root: ElementNode | undefined;
  componentName: string | undefined;
  props: unknown[] | undefined;
  state: unknown[] | undefined;
  diagnostics: Diagnostic[];
  parseMs: number;
}

/**
 * Parse a Nova source document and collect diagnostics (syntax + optional
 * accessibility) in a single, pure step. Never mutates global state and is
 * safe to run inside a `worker_threads` worker.
 */
export function analyzeDocument(options: AnalyzeDocumentOptions): AnalysisResult {
  const started = performance.now();
  const tokens = new Tokenizer(options.text).tokenize();
  const parser = new Parser(
    tokens,
    options.uri,
    options.version ?? 1,
    options.projectRevision ?? 1
  );
  const parseResult = parser.parse();
  const diagnostics = [...parseResult.diagnostics];
  if (parseResult.root && options.includeA11y !== false) {
    diagnostics.push(
      ...collectAccessibilityDiagnostics(
        parseResult.root,
        options.uri,
        options.version ?? 1,
        options.projectRevision ?? 1
      )
    );
  }
  return {
    root: parseResult.root ?? undefined,
    componentName: parseResult.componentName ?? undefined,
    props: parseResult.props ?? undefined,
    state: parseResult.state ?? undefined,
    diagnostics,
    parseMs: performance.now() - started,
  };
}
