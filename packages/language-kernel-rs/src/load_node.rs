//! The napi-rs bridge: exports the kernel to Node as a native addon.
//!
//! Data crosses as UTF-16 strings (the lexer contract) and JSON strings
//! (the shared subset codecs in this crate), so the wire format is exactly
//! what the TS side already consumes - no object schemas to keep in sync.

use napi_derive::napi;

use crate::{parser, tokens_to_json, Tokenizer};

/// Tokenize a `.nv` source: the TS-shaped `Token` array as a JSON string.
#[napi]
pub fn tokenize_json(source: String) -> String {
    let tokens = Tokenizer::new(&source).tokenize();
    serde_json::to_string(&tokens_to_json(&tokens)).expect("token JSON")
}

/// Parse a `.nv` source: the TS-shaped `{root, diagnostics, componentName,
/// props, state}` subset as a JSON string.
#[napi]
pub fn parse_json(source: String) -> String {
    let tokens = Tokenizer::new(&source).tokenize();
    serde_json::to_string(&parser::parse_tokens(&tokens).to_json()).expect("parse JSON")
}
