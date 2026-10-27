//! The napi-rs bridge: exports the kernel to Node as a native addon.
//!
//! Two wire formats:
//!   JSON strings (`tokenizeJson`/`parseJson`) - the parity contract and the
//!     CLI-standin fallback; every shape is the TS one.
//!   Flat buffers (`tokenizeBuf`, the zero-copy fast path) - one `Int32Array`
//!     per numeric field + one arena `String` for all values + per-value
//!     offsets, nothing serialized per-token and nothing `JSON.parse`-d on
//!     the JS side.

use napi::bindgen_prelude::Int32Array;
use napi::Result;
use napi_derive::napi;

use crate::{parser, tokens_to_json_string, TokenErrorKind, TokenType, Tokenizer};

/// The zero-copy token wire (see the module docs).
#[napi(object)]
pub struct KernelTokenBuffers {
  /// Token type indexes into `tokenTypeTable()`.
  pub types: Int32Array,
  /// UTF-16 start offsets.
  pub starts: Int32Array,
  /// UTF-16 end offsets.
  pub ends: Int32Array,
  /// Error kind indexes into `tokenErrorTable()`, or `-1` for none.
  pub errors: Int32Array,
  /// Every token value concatenated.
  pub values: String,
  /// `values[valueOffsets[i] .. valueOffsets[i+1]]` is token i's value;
  /// `valueOffsets.len() == starts.len() + 1`.
  pub value_offsets: Int32Array,
}

/// The exact type-name order `packages/language/src/kernel.ts` uses.
#[napi]
pub fn token_type_table() -> Vec<String> {
  vec![
    "KEYWORD", "IDENTIFIER", "STRING", "NUMBER", "LBRACE", "RBRACE", "LPAREN", "RPAREN", "COLON",
    "COMMA", "EQUALS", "OPERATOR", "DOT", "ERROR", "EOF",
  ]
  .into_iter()
  .map(str::to_string)
  .collect()
}

/// The exact error-kind order `packages/language/src/kernel.ts` uses.
#[napi]
pub fn token_error_table() -> Vec<String> {
  vec!["UNTERMINATED_STRING", "UNEXPECTED_TOKEN"]
    .into_iter()
    .map(str::to_string)
    .collect()
}

fn type_index(tt: TokenType) -> i32 {
  match tt {
    TokenType::Keyword => 0,
    TokenType::Identifier => 1,
    TokenType::String => 2,
    TokenType::Number => 3,
    TokenType::LBrace => 4,
    TokenType::RBrace => 5,
    TokenType::LParen => 6,
    TokenType::RParen => 7,
    TokenType::Colon => 8,
    TokenType::Comma => 9,
    TokenType::Equals => 10,
    TokenType::Operator => 11,
    TokenType::Dot => 12,
    TokenType::Error => 13,
    TokenType::Eof => 14,
  }
}

fn error_index(k: TokenErrorKind) -> i32 {
  match k {
    TokenErrorKind::UnterminatedString => 0,
    TokenErrorKind::UnexpectedToken => 1,
  }
}

/// Tokenize into the flat buffers described by `KernelTokenBuffers`.
#[napi]
pub fn tokenize_buf(source: String) -> Result<KernelTokenBuffers> {
  let tokens = Tokenizer::new(&source).tokenize();
  let n = tokens.len();
  let mut types = vec![0i32; n];
  let mut starts = vec![0i32; n];
  let mut ends = vec![0i32; n];
  let mut errors = vec![-1i32; n];
  let mut value_offsets = vec![0i32; n + 1];
  let mut units = Vec::with_capacity(source.chars().count() * 2);
  for (idx, t) in tokens.iter().enumerate() {
    types[idx] = type_index(t.token_type);
    starts[idx] = t.start as i32;
    ends[idx] = t.end as i32;
    if let Some(k) = t.error {
      errors[idx] = error_index(k);
    }
    let mut acc = value_offsets[idx];
    for u in t.value.encode_utf16() {
      units.push(u);
      acc += 1;
    }
    value_offsets[idx + 1] = acc;
  }
  // The arena arrives in V8 as a UTF-16-backed string exactly like any JS
  // string. The TS corpus only exercises unpaired surrogate halves OUTSIDE
  // strings (the documented representability drift); if that corpus ever
  // feeds the buffered path, fall back to joining values directly (identical
  // concatenation, no arena fast path claim of UTF-16 identity).
  let values = String::from_utf16(&units)
    .unwrap_or_else(|_| tokens.iter().map(|t| t.value.clone()).collect::<String>());
  Ok(KernelTokenBuffers {
    types: types.into(),
    starts: starts.into(),
    ends: ends.into(),
    errors: errors.into(),
    values,
    value_offsets: value_offsets.into(),
  })
}

/// Tokenize a `.nv` source: the TS-shaped `Token` array as a JSON string.
#[napi]
pub fn tokenize_json(source: String) -> String {
  let tokens = Tokenizer::new(&source).tokenize();
  tokens_to_json_string(&tokens)
}

/// Parse a `.nv` source: the TS-shaped `{root, diagnostics, componentName,
/// props, state}` subset as a JSON string.
#[napi]
pub fn parse_json(source: String) -> String {
  let tokens = Tokenizer::new(&source).tokenize();
  serde_json::to_string(&parser::parse_tokens(&tokens).to_json()).expect("parse JSON")
}
