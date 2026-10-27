//! The parity CLI: reads a `.nv` source on stdin and prints either the Rust
//! tokenizer's tokens (`tokenize` mode) or the parser's result (`parse`
//! mode) as one JSON array - the TS-shaped subset `tests/parity.test.ts`
//! compares against the TypeScript kernel.

use std::io::Read;

use nova_language_kernel::{parse_source, TokenErrorKind, TokenType, Tokenizer};

fn token_to_json(t: &nova_language_kernel::Token) -> serde_json::Value {
    let mut obj = serde_json::json!({
        "type": token_type_name(t.token_type),
        "value": t.value,
        "start": t.start,
        "end": t.end,
    });
    if let Some(kind) = t.error {
        obj["error"] = serde_json::Value::String(kind_name(kind).to_string());
    }
    obj
}

fn token_type_name(tt: TokenType) -> &'static str {
    match tt {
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

fn kind_name(k: TokenErrorKind) -> &'static str {
    match k {
        TokenErrorKind::UnterminatedString => "UNTERMINATED_STRING",
        TokenErrorKind::UnexpectedToken => "UNEXPECTED_TOKEN",
    }
}

fn main() {
    let mode = std::env::args().nth(1).unwrap_or_else(|| "tokenize".into());
    let mut source = String::new();
    std::io::stdin().read_to_string(&mut source).expect("read stdin");
    if mode == "parse" {
        let result = parse_source(&source);
        println!("{}", serde_json::to_string(&result.to_json()).expect("serialize"));
    } else {
        let tokens = Tokenizer::new(&source).tokenize();
        let json: Vec<serde_json::Value> = tokens.iter().map(token_to_json).collect();
        println!("{}", serde_json::to_string(&json).expect("serialize"));
    }
}
