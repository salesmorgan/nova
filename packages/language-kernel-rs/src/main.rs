//! The parity CLI: reads a `.nv` source on stdin and prints either the Rust
//! tokenizer's tokens (`tokenize` mode) or the parser's result (`parse`
//! mode) as one JSON document - the TS-shaped subset `tests/parity.test.ts`
//! compares against the TypeScript kernel. The napi addon (`--features
//! addon`) exposes the same wire format through `@nova/language-kernel-rs`.

use std::io::Read;

use nova_language_kernel::{parse_source, tokens_to_json, Tokenizer};

fn main() {
    let mode = std::env::args().nth(1).unwrap_or_else(|| "tokenize".into());
    let mut source = String::new();
    std::io::stdin().read_to_string(&mut source).expect("read stdin");
    if mode == "parse" {
        let result = parse_source(&source);
        println!("{}", serde_json::to_string(&result.to_json()).expect("serialize"));
    } else {
        let tokens = Tokenizer::new(&source).tokenize();
        println!(
            "{}",
            serde_json::to_string(&tokens_to_json(&tokens)).expect("serialize")
        );
    }
}
