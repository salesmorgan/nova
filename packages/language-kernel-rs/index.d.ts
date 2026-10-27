/**
 * @nova/language-kernel-rs - the Rust language kernel for Node.
 * Syntax shapes mirror the TypeScript engine's output exactly (the parity
 * contract with @nova/language); here only as loose structural types.
 */

export interface KernelToken {
  type:
    | "KEYWORD" | "IDENTIFIER" | "STRING" | "NUMBER"
    | "LBRACE" | "RBRACE" | "LPAREN" | "RPAREN"
    | "COLON" | "COMMA" | "EQUALS" | "OPERATOR" | "DOT"
    | "ERROR" | "EOF";
  value: string | number;
  start: number;
  end: number;
  error?: "UNTERMINATED_STRING" | "UNEXPECTED_TOKEN";
}

export interface KernelDiagnostic {
  code: string;
  message?: string;
  primary?: { start: number; end: number };
}

export interface KernelParseResult {
  root?: unknown;
  diagnostics: KernelDiagnostic[];
  componentName?: string;
  props?: unknown[];
  state?: unknown[];
}

export type KernelMode = "addon" | "cli" | null;

export declare function currentKernelMode(): KernelMode;
export declare function tokenizeSource(source: string): KernelToken[];
export declare function parseSource(source: string): KernelParseResult;
export declare function debugInfo(): { mode: KernelMode; bin: string | null };

export {};
