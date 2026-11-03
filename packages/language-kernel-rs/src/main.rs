//! The parity CLI: reads a `.nv` source on stdin and prints either the Rust
//! tokenizer's tokens (`tokenize` mode) or the parser's result (`parse`
//! mode) as one JSON document - the TS-shaped subset `tests/parity.test.ts`
//! compares against the TypeScript kernel. The napi addon (`--features
//! addon`) exposes the same wire format through `@nova/language-kernel-rs`.

use std::io::Read;

use nova_language_kernel::{parse_source, render_source_html_with, tokens_to_json_string, Scope, Tokenizer};

fn main() {
    let mode = std::env::args().nth(1).unwrap_or_else(|| "tokenize".into());
    let mut source = String::new();
    std::io::stdin().read_to_string(&mut source).expect("read stdin");
    match mode.as_str() {
        "parse" => {
            let result = parse_source(&source);
            println!("{}", serde_json::to_string(&result.to_json()).expect("serialize"));
        }
        "render" => {
            // Wire: the `.nv` source, then a `\n\n\n` marker, then an optional
            // scope document (a JSON object name -> value, insertion-ordered).
            let (nv, scope) = split_scope(&source);
            match render_source_html_with(&nv, &scope) {
                Ok(html) => println!(
                    "{{\"ok\":true,\"html\":{}}}",
                    serde_json::to_string(&html).expect("serialize")
                ),
                Err((kind, why)) => println!(
                    "{{\"ok\":false,\"kind\":{}}}",
                    serde_json::to_string(&format!("{kind}:{why}")).expect("serialize")
                ),
            };
        }
        _ => {
            let tokens = Tokenizer::new(&source).tokenize();
            println!("{}", tokens_to_json_string(&tokens));
        }
    }
}

/// Split the render input into the source and the scope document.
fn split_scope(input: &str) -> (String, Scope) {
    let (nv, scope_json) = match input.split_once("\n\n\n") {
        Some((a, b)) => (a.to_string(), b.to_string()),
        None => (input.to_string(), String::new()),
    };
    let scope = if scope_json.trim().is_empty() {
        Vec::new()
    } else {
        match serde_json::from_str::<serde_json::Value>(scope_json.trim()) {
            Ok(serde_json::Value::Object(map)) => map.into_iter().collect(),
            _ => Vec::new(),
        }
    };
    (nv, scope)
}
