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
  | "EOF";

export interface Token {
  type: TokenType;
  value: string;
  start: number;
  end: number;
}

export class Tokenizer {
  private pos = 0;
  private readonly src: string;

  constructor(source: string) {
    this.src = source;
  }

  public tokenize(token?: CancellationToken): Token[] {
    const tokens: Token[] = [];

    while (this.pos < this.src.length) {
      if (token?.isCancelled) {
        token.throwIfCancelled();
      }

      const ch = this.src[this.pos];

      // Whitespace
      if (/\s/.test(ch)) {
        this.pos++;
        continue;
      }

      // Single line comments
      if (ch === "/" && this.src[this.pos + 1] === "/") {
        while (this.pos < this.src.length && this.src[this.pos] !== "\n") {
          this.pos++;
        }
        continue;
      }

      // Delimiters
      if (ch === "{") {
        tokens.push({ type: "LBRACE", value: "{", start: this.pos, end: ++this.pos });
        continue;
      }
      if (ch === "}") {
        tokens.push({ type: "RBRACE", value: "}", start: this.pos, end: ++this.pos });
        continue;
      }
      if (ch === "(") {
        tokens.push({ type: "LPAREN", value: "(", start: this.pos, end: ++this.pos });
        continue;
      }
      if (ch === ")") {
        tokens.push({ type: "RPAREN", value: ")", start: this.pos, end: ++this.pos });
        continue;
      }
      if (ch === ":") {
        tokens.push({ type: "COLON", value: ":", start: this.pos, end: ++this.pos });
        continue;
      }
      if (ch === ",") {
        tokens.push({ type: "COMMA", value: ",", start: this.pos, end: ++this.pos });
        continue;
      }

      // Strings
      if (ch === '"' || ch === "'") {
        const quote = ch;
        const start = this.pos++;
        let val = "";
        while (this.pos < this.src.length && this.src[this.pos] !== quote) {
          val += this.src[this.pos++];
        }
        if (this.pos < this.src.length) {
          this.pos++; // closing quote
        }
        tokens.push({ type: "STRING", value: val, start, end: this.pos });
        continue;
      }

      // Identifiers / Keywords
      if (/[a-zA-Z_]/.test(ch)) {
        const start = this.pos;
        let val = "";
        while (this.pos < this.src.length && /[a-zA-Z0-9_\-]/.test(this.src[this.pos])) {
          val += this.src[this.pos++];
        }
        const isKeyword = ["component", "render", "state", "style", "view", "text", "button", "image"].includes(val);
        tokens.push({
          type: isKeyword ? "KEYWORD" : "IDENTIFIER",
          value: val,
          start,
          end: this.pos,
        });
        continue;
      }

      // Numbers
      if (/[0-9]/.test(ch)) {
        const start = this.pos;
        let val = "";
        while (this.pos < this.src.length && /[0-9.]/.test(this.src[this.pos])) {
          val += this.src[this.pos++];
        }
        tokens.push({ type: "NUMBER", value: val, start, end: this.pos });
        continue;
      }

      // Unknown token fallback
      this.pos++;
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
