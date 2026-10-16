/**
 * @nova/language
 * Incremental, cancellation-aware Tokenizer, AST parser, and Diagnostics Emitter
 * for Nova declarative component templates (.nova files).
 */

import { CancellationToken } from "@nova/core";
import { Diagnostic, DiagnosticCodes } from "@nova/diagnostics";
import { ElementNode } from "@nova/project-model";

export type TokenType =
  | "KEYWORD"
  | "IDENTIFIER"
  | "STRING"
  | "NUMBER"
  | "LBRACE"
  | "RBRACE"
  | "LPAREN"
  | "RPAREN"
  | "COLON"
  | "COMMA"
  | "ERROR"
  | "EOF";

export interface Token {
  type: TokenType;
  value: string;
  start: number;
  end: number;
  error?: "UNTERMINATED_STRING" | "UNEXPECTED_TOKEN";
}

export class Tokenizer {
  private pos = 0;
  private readonly src: string;
  private readonly len: number;

  constructor(source: string) {
    this.src = source;
    this.len = source.length;
  }

  public tokenize(token?: CancellationToken): Token[] {
    const tokens: Token[] = [];
    const src = this.src;
    const len = this.len;

    while (this.pos < len) {
      if (token?.isCancelled) {
        token.throwIfCancelled();
      }

      const code = src.charCodeAt(this.pos);

      // Whitespace: space (32), \t (9), \n (10), \r (13)
      if (code === 32 || code === 9 || code === 10 || code === 13) {
        this.pos++;
        continue;
      }

      // Single line comments: // (47, 47)
      if (code === 47 && src.charCodeAt(this.pos + 1) === 47) {
        this.pos += 2;
        while (this.pos < len && src.charCodeAt(this.pos) !== 10) {
          this.pos++;
        }
        continue;
      }

      // Delimiters
      if (code === 123) { // '{'
        tokens.push({ type: "LBRACE", value: "{", start: this.pos, end: ++this.pos });
        continue;
      }
      if (code === 125) { // '}'
        tokens.push({ type: "RBRACE", value: "}", start: this.pos, end: ++this.pos });
        continue;
      }
      if (code === 40) { // '('
        tokens.push({ type: "LPAREN", value: "(", start: this.pos, end: ++this.pos });
        continue;
      }
      if (code === 41) { // ')'
        tokens.push({ type: "RPAREN", value: ")", start: this.pos, end: ++this.pos });
        continue;
      }
      if (code === 58) { // ':'
        tokens.push({ type: "COLON", value: ":", start: this.pos, end: ++this.pos });
        continue;
      }
      if (code === 44) { // ','
        tokens.push({ type: "COMMA", value: ",", start: this.pos, end: ++this.pos });
        continue;
      }

      // Strings: '"' (34) or "'" (39)
      if (code === 34 || code === 39) {
        const quoteCode = code;
        const start = this.pos++;
        const contentStart = this.pos;
        while (this.pos < len && src.charCodeAt(this.pos) !== quoteCode) {
          if (src.charCodeAt(this.pos) === 10) break; // Unterminated across newline
          this.pos++;
        }
        const isTerminated = this.pos < len && src.charCodeAt(this.pos) === quoteCode;
        const val = src.substring(contentStart, this.pos);
        if (isTerminated) {
          this.pos++; // closing quote
          tokens.push({ type: "STRING", value: val, start, end: this.pos });
        } else {
          tokens.push({ type: "ERROR", value: val, start, end: this.pos, error: "UNTERMINATED_STRING" });
        }
        continue;
      }

      // Identifiers / Keywords: a-z (97-122), A-Z (65-90), _ (95)
      if ((code >= 97 && code <= 122) || (code >= 65 && code <= 90) || code === 95) {
        const start = this.pos++;
        while (this.pos < len) {
          const c = src.charCodeAt(this.pos);
          if (
            (c >= 97 && c <= 122) ||
            (c >= 65 && c <= 90) ||
            (c >= 48 && c <= 57) ||
            c === 95 ||
            c === 45 // '-'
          ) {
            this.pos++;
          } else {
            break;
          }
        }
        const val = src.substring(start, this.pos);
        const isKeyword =
          val === "component" ||
          val === "render" ||
          val === "state" ||
          val === "style" ||
          val === "view" ||
          val === "text" ||
          val === "button" ||
          val === "image";

        tokens.push({
          type: isKeyword ? "KEYWORD" : "IDENTIFIER",
          value: val,
          start,
          end: this.pos,
        });
        continue;
      }

      // Numbers: 0-9 (48-57)
      if (code >= 48 && code <= 57) {
        const start = this.pos++;
        while (this.pos < len) {
          const c = src.charCodeAt(this.pos);
          if ((c >= 48 && c <= 57) || c === 46) { // '.'
            this.pos++;
          } else {
            break;
          }
        }
        tokens.push({ type: "NUMBER", value: src.substring(start, this.pos), start, end: this.pos });
        continue;
      }

      // Unknown character token error
      const unknownStart = this.pos++;
      tokens.push({
        type: "ERROR",
        value: src.charAt(unknownStart),
        start: unknownStart,
        end: this.pos,
        error: "UNEXPECTED_TOKEN",
      });
    }

    tokens.push({ type: "EOF", value: "", start: this.pos, end: this.pos });
    return tokens;
  }
}

export interface ParseResult {
  root?: ElementNode;
  diagnostics: Diagnostic[];
}

export class Parser {
  private tokens: Token[] = [];
  private current = 0;
  private uri: string;
  private version: number;

  constructor(tokens: Token[], uri = "untitled.nova", version = 1) {
    this.tokens = tokens;
    this.uri = uri;
    this.version = version;
  }

  public parse(cancellationToken?: CancellationToken): ParseResult {
    const diagnostics: Diagnostic[] = [];

    // Scan for lexical errors first
    for (const tok of this.tokens) {
      if (tok.type === "ERROR") {
        if (tok.error === "UNTERMINATED_STRING") {
          diagnostics.push({
            id: `diag-str-${tok.start}`,
            code: DiagnosticCodes.LANG_UNTERMINATED_STRING,
            severity: "error",
            impact: "blocking",
            recovery: "needs-user-action",
            origin: "nova-language",
            title: "Unterminated string literal",
            message: `String literal starting at offset ${tok.start} was not closed before line break or end of file.`,
            fingerprint: `fp-unterminated-string-${tok.start}`,
            projectRevision: 1,
            documentVersion: this.version,
            primary: {
              uri: this.uri,
              start: tok.start,
              end: tok.end,
            },
          });
        } else {
          diagnostics.push({
            id: `diag-tok-${tok.start}`,
            code: DiagnosticCodes.LANG_UNEXPECTED_TOKEN,
            severity: "error",
            impact: "blocking",
            recovery: "continue",
            origin: "nova-language",
            title: "Unexpected character or token",
            message: `Unexpected token '${tok.value}' encountered at offset ${tok.start}.`,
            fingerprint: `fp-unexpected-token-${tok.start}`,
            projectRevision: 1,
            documentVersion: this.version,
            primary: {
              uri: this.uri,
              start: tok.start,
              end: tok.end,
            },
          });
        }
      }
    }

    let rootNode: ElementNode = {
      id: "root",
      tag: "view",
      attributes: {},
      styles: {},
      children: [],
    };

    while (!this.isAtEnd()) {
      cancellationToken?.throwIfCancelled();

      const tok = this.peek();
      if (tok.type === "KEYWORD" && tok.value === "component") {
        this.advance(); // consume component
        const nameTok = this.peek();
        if (nameTok.type === "IDENTIFIER") {
          this.advance();
        }

        if (this.peek().type === "LBRACE") {
          this.advance();
          // parse body
          while (!this.isAtEnd() && this.peek().type !== "RBRACE") {
            const bodyTok = this.peek();
            if (bodyTok.type === "KEYWORD" && bodyTok.value === "render") {
              this.advance();
              if (this.peek().type === "LBRACE") {
                this.advance();
                rootNode = this.parseElement(diagnostics);
                if (this.peek().type === "RBRACE") {
                  this.advance();
                }
              }
            } else {
              this.advance();
            }
          }
          if (this.peek().type === "RBRACE") {
            this.advance();
          }
        }
      } else {
        this.advance();
      }
    }

    return {
      root: rootNode,
      diagnostics,
    };
  }

  private parseElement(diagnostics: Diagnostic[]): ElementNode {
    const tok = this.advance();
    const tag = tok.value;
    const node: ElementNode = {
      id: `${tag}-${tok.start}`,
      tag,
      attributes: {},
      styles: {},
      children: [],
    };

    // Attribute parenthesis: (key: "value")
    if (this.peek().type === "LPAREN") {
      this.advance();
      while (!this.isAtEnd() && this.peek().type !== "RPAREN") {
        const keyTok = this.advance();
        if (this.peek().type === "COLON") {
          this.advance();
          const valTok = this.advance();
          node.attributes[keyTok.value] = valTok.value;
        }
        if (this.peek().type === "COMMA") {
          this.advance();
        }
      }
      if (this.peek().type === "RPAREN") {
        this.advance();
      }
    }

    // Children block: { ... }
    if (this.peek().type === "LBRACE") {
      this.advance();
      while (!this.isAtEnd() && this.peek().type !== "RBRACE") {
        if (["view", "text", "button", "image"].includes(this.peek().value)) {
          const childNode = this.parseElement(diagnostics);
          node.children.push(childNode);
        } else {
          this.advance();
        }
      }
      if (this.peek().type === "RBRACE") {
        this.advance();
      }
    }

    return node;
  }

  private peek(): Token {
    return this.tokens[this.current] || { type: "EOF", value: "", start: 0, end: 0 };
  }

  private advance(): Token {
    if (!this.isAtEnd()) this.current++;
    return this.tokens[this.current - 1];
  }

  private isAtEnd(): boolean {
    return this.current >= this.tokens.length || this.tokens[this.current].type === "EOF";
  }
}
