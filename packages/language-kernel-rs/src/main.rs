//! The parity CLI: reads a `.nv` source on stdin and prints the Rust
//! tokenizer's tokens as one JSON array on stdout - the exact shape the TS
//! `Token` interface has (minus the derivable `quote` field). This is what
//! `tests/parity.test.ts` compares against the TypeScript tokenizer.

use std::io::Read;

use nova_language_kernel::{TokenErrorKind, TokenType};
use serde_json::Value;

fn token_type(ts: TokenType) -> &'static str {
    match ts {
        TokenType::Keyword => "KEYWORD",
        TokenType::Identifier => "IDENTIFIER",
        TokenType::String => "STRING",
        TokenType::Number => "NUMBER",
        TokenType::LBrace => "LBRACE",
        TokenType::RBrace => "RBRACE",
        TokenType::LParen => "LPAREN",
        TokenType::RParen => "RPAREN",
        TokenType::Colon => "COLON",
        TokenType::Comma => "COMMA",
        TokenType::Equals => "EQUALS",
        TokenType::Operator => "OPERATOR",
        TokenType::Dot => "DOT",
        TokenType::Error => "ERROR",
        TokenType::Eof => "EOF",
    }
}

fn main() {
    let mut source = String::new();
    std::io::stdin().read_to_string(&mut source).expect("read stdin");
    let tokens = nova_language_kernel::Tokenizer::new(&source).tokenize();
    let json: Vec<Value> = tokens
        .iter()
        .map(|t| {
            let mut obj = serde_json::json!({
                "type": token_type(t.token_type),
                "value": t.value,
                "start": t.start,
                "end": t.end,
            });
            if let Some(kind) = t.error {
                obj["error"] = Value::String(match kind {
                    TokenErrorKind::UnterminatedString => "UNTERMINATED_STRING".to_string(),
                    TokenErrorKind::UnexpectedToken => "UNEXPECTED_TOKEN".to_string(),
                });
            }
            obj
        })
        .collect();
    println!("{}", serde_json::to_string(&json).expect("serialize"));
}

// The cdylib wrapper would set this up; the bridge (what's left, step 3)
// replaces this binary with a direct load.
