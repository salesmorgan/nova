//! The .nv parser, ported 1:1 from `packages/language/src/index.ts`
//! (`class Parser` and the tables it reads). The parity suite
//! (`tests/parity.test.ts`) compares the element tree and the diagnostic
//! `(code, start, end)` stream against the TypeScript parser for every
//! `.nv` source in the repo, so every branch here mirrors a TS branch:
//! same fallback order, same dedupe rule, same insertion order in maps.

use std::collections::HashSet;

use serde_json::Value;

use crate::{Token, TokenErrorKind, TokenType};

// ── Tables (TS constants) ─────────────────────────────────────────────────

/// Built-in element catalog: (tag, html, void).
pub const NOVA_ELEMENT_CATALOG: &[(&str, &str, bool)] = &[
    ("view", "div", false),
    ("container", "div", false),
    ("card", "div", false),
    ("grid", "div", false),
    ("section", "section", false),
    ("nav", "nav", false),
    ("header", "header", false),
    ("footer", "footer", false),
    ("main", "main", false),
    ("aside", "aside", false),
    ("article", "article", false),
    ("text", "p", false),
    ("heading", "h2", false),
    ("link", "a", false),
    ("button", "button", false),
    ("label", "label", false),
    ("input", "input", true),
    ("textarea", "textarea", false),
    ("select", "select", false),
    ("option", "option", false),
    ("form", "form", false),
    ("list", "ul", false),
    ("item", "li", false),
    ("image", "img", true),
    ("video", "video", false),
    ("audio", "audio", false),
    ("svg", "svg", false),
    ("script", "script", false),
    ("widget", "div", false),
    ("model", "div", false),
    ("scene3d", "div", false),
    ("camera", "div", false),
    ("light", "div", false),
    ("object", "div", false),
    ("timeline", "div", false),
    ("track", "div", false),
    ("stylesheet", "link", true),
    ("field", "div", false),
    ("icon", "svg", false),
    ("dialog", "div", false),
    ("stat", "div", false),
    ("badge", "span", false),
    ("table", "table", false),
    ("row", "tr", false),
    ("cell", "td", false),
];

fn catalog_entry(tag: &str) -> Option<&'static (&'static str, &'static str, bool)> {
    NOVA_ELEMENT_CATALOG.iter().find(|(name, _, _)| *name == tag)
}

pub fn is_void_element(tag: &str) -> bool {
    catalog_entry(tag).map(|e| e.2).unwrap_or(false)
}

/// Positional content shorthand attributes.
pub const POSITIONAL_CONTENT_ATTR: &[(&str, &str)] = &[
    ("text", "content"),
    ("heading", "content"),
    ("label", "content"),
    ("option", "content"),
    ("item", "content"),
    ("cell", "content"),
    ("link", "content"),
    ("button", "label"),
];

/// Short aliases (`btn`, `img`, `p`, `h1`..`h5`) parse to canonical tags.
pub const TAG_ALIASES: &[(&str, &str)] = &[
    ("btn", "button"),
    ("img", "image"),
    ("p", "text"),
    ("h1", "heading"),
    ("h2", "heading"),
    ("h3", "heading"),
    ("h4", "heading"),
    ("h5", "heading"),
];

pub const NOVA_FOR_OPTIONS: &[&str] = &["virtual", "overscan"];
pub const MAX_PARSE_DEPTH: usize = 512;

fn positional_attr(tag: &str) -> Option<&'static str> {
    POSITIONAL_CONTENT_ATTR.iter().find(|(t, _)| *t == tag).map(|(_, a)| *a)
}

fn tag_alias(value: &str) -> Option<&'static str> {
    TAG_ALIASES.iter().find(|(a, _)| *a == value).map(|(_, t)| *t)
}

/// `/^[A-Z][a-zA-Z0-9_]*$/`
fn is_component_name(value: &str) -> bool {
    let mut chars = value.chars();
    match chars.next() {
        Some(c) if c.is_ascii_uppercase() => chars.all(|c| c.is_ascii_alphanumeric() || c == '_'),
        _ => false,
    }
}

fn is_element_start_token(tok: &Token) -> bool {
    if tok.token_type != TokenType::Keyword && tok.token_type != TokenType::Identifier {
        return false;
    }
    catalog_entry(&tok.value).is_some() || tag_alias(&tok.value).is_some() || is_component_name(&tok.value)
}

// ── String escaping (TS helpers) ──────────────────────────────────────────

pub fn unescape_nova_string(val: &str) -> String {
    if !val.contains('\\') {
        return val.to_string();
    }
    let mut out = String::with_capacity(val.len());
    let mut chars = val.chars().peekable();
    while let Some(c) = chars.next() {
        if c != '\\' {
            out.push(c);
            continue;
        }
        match chars.peek() {
            None => out.push('\\'),
            Some(&next) => {
                if next == '\n' || next == '\r' {
                    chars.next();
                    if next == '\r' && chars.peek() == Some(&'\n') {
                        chars.next();
                    }
                    continue; // line continuation: nothing emitted
                }
                chars.next();
                match next {
                    '"' => out.push('"'),
                    '\'' => out.push('\''),
                    '\\' => out.push('\\'),
                    'n' => out.push('\n'),
                    'r' => out.push('\r'),
                    't' => out.push('\t'),
                    'b' => out.push('\u{8}'),
                    'f' => out.push('\u{C}'),
                    'v' => out.push('\u{B}'),
                    '0' => out.push('\0'),
                    other => {
                        // Unknown escape keeps the backslash (round-trip lossless).
                        out.push('\\');
                        out.push(other);
                    }
                }
            }
        }
    }
    out
}

pub fn escape_nova_string(val: &str) -> String {
    let mut out = String::with_capacity(val.len());
    for c in val.chars() {
        match c {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            '\u{8}' => out.push_str("\\b"),
            '\u{C}' => out.push_str("\\f"),
            '\u{B}' => out.push_str("\\v"),
            '\0' => out.push_str("\\0"),
            other => out.push(other),
        }
    }
    out
}

/// TS `joinExpressionParts`: spaces between parts, member-access dots glue.
fn join_expression_parts(parts: Vec<String>) -> String {
    let mut out = String::new();
    for p in parts {
        if p == "." {
            while out.ends_with(' ') {
                out.pop();
            }
            out.push('.');
        } else if out.ends_with('.') {
            out.push_str(&p);
        } else {
            if !out.is_empty() {
                out.push(' ');
            }
            out.push_str(&p);
        }
    }
    out.trim().to_string()
}

// ── Value types ───────────────────────────────────────────────────────────

#[derive(Debug, Clone, PartialEq)]
pub enum AttrValue {
    Str(String),
    Num(f64),
    Bool(bool),
}

/// JS-style number rendering: integral values lose the decimal point.
fn ts_number_json(n: f64) -> Value {
    if n.fract() == 0.0 && n.abs() < 1e15 {
        Value::from(n as i64)
    } else {
        Value::from(n)
    }
}

/// TS `Number(token)` semantics for the values the lexer produces; NaN never
/// reaches the TS "number" branch (Number NaN → string) so neither does Rust.
fn ts_parse_number(value: &str) -> Option<f64> {
    if value.is_empty() {
        return None;
    }
    match value.parse::<f64>() {
        Ok(n) if n.is_finite() && !n.is_nan() => Some(n),
        _ => None,
    }
}

impl AttrValue {
    pub fn to_json(&self) -> Value {
        match self {
            AttrValue::Str(s) => Value::String(s.clone()),
            AttrValue::Bool(b) => Value::Bool(*b),
            AttrValue::Num(n) => ts_number_json(*n),
        }
    }
}

/// Insertion-ordered map with JS-object overwrite semantics (a duplicate
/// assignment keeps the original position).
#[derive(Debug, Clone, PartialEq, Default)]
pub struct OrderedMap {
    entries: Vec<(String, AttrValue)>,
}

impl OrderedMap {
    pub fn get(&self, key: &str) -> Option<&AttrValue> {
        self.entries.iter().find(|(k, _)| k == key).map(|(_, v)| v)
    }
    pub fn set(&mut self, key: String, value: AttrValue) {
        if let Some(entry) = self.entries.iter_mut().find(|(k, _)| *k == key) {
            entry.1 = value;
        } else {
            self.entries.push((key, value));
        }
    }
    pub fn remove(&mut self, key: &str) {
        self.entries.retain(|(k, _)| k != key);
    }
    /// Insertion order iteration (the renderer walks attributes in the order
    /// their declarations appeared).
    pub fn iter(&self) -> impl Iterator<Item = (&String, &AttrValue)> {
        self.entries.iter().map(|(k, v)| (k, v))
    }
    pub fn to_json(&self) -> Value {
        let mut map = serde_json::Map::new();
        for (k, v) in &self.entries {
            map.insert(k.clone(), v.to_json());
        }
        Value::Object(map)
    }
}

#[derive(Debug, Clone, PartialEq, Default)]
pub struct ElementNode {
    pub id: String,
    pub tag: String,
    pub attributes: OrderedMap,
    pub styles: OrderedMap,
    pub children: Vec<ElementNode>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct DiagnosticInfo {
    pub code: &'static str,
    pub start: usize,
    pub end: usize,
}

pub const LANG_UNEXPECTED_TOKEN: &str = "NOVA-LANG-1001";
pub const LANG_MISSING_DELIMITER: &str = "NOVA-LANG-1002";
pub const LANG_UNTERMINATED_STRING: &str = "NOVA-LANG-1003";
pub const LANG_MALFORMED_BLOCK: &str = "NOVA-LANG-1004";
pub const LANG_INVALID_PROPERTY_VALUE: &str = "NOVA-LANG-2002";
pub const LANG_INVALID_NESTING: &str = "NOVA-LANG-2003";

#[derive(Debug, Clone, PartialEq)]
pub struct ComponentProp {
    pub name: String,
    pub default_value: Option<AttrValue>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ComponentState {
    pub name: String,
    pub initial_value: AttrValue,
    pub load: Option<String>,
}

#[derive(Debug, Clone, Default)]
pub struct ParseResult {
    pub root: Option<ElementNode>,
    pub diagnostics: Vec<DiagnosticInfo>,
    pub component_name: Option<String>,
    pub props: Vec<ComponentProp>,
    pub state: Vec<ComponentState>,
}

impl ParseResult {
    pub fn to_json(&self) -> Value {
        let root = match &self.root {
            None => Value::Null,
            Some(node) => json_node(node),
        };
        serde_json::json!({
            "root": root,
            "diagnostics": self.diagnostics.iter().map(|d| serde_json::json!({
                "code": d.code, "start": d.start, "end": d.end,
            })).collect::<Vec<_>>(),
            "componentName": match &self.component_name { Some(n) => Value::String(n.clone()), None => Value::Null },
            "props": self.props.iter().map(|p| {
                let mut obj = serde_json::json!({ "name": p.name });
                if let Some(v) = &p.default_value {
                    obj["defaultValue"] = v.to_json();
                }
                obj
            }).collect::<Vec<_>>(),
            "state": self.state.iter().map(|s| {
                let mut obj = serde_json::json!({ "name": s.name, "initialValue": s.initial_value.to_json() });
                if let Some(url) = &s.load {
                    obj["load"] = Value::String(url.clone());
                }
                obj
            }).collect::<Vec<_>>(),
        })
    }
}

fn json_node(node: &ElementNode) -> Value {
    serde_json::json!({
        "id": node.id,
        "tag": node.tag,
        "attributes": node.attributes.to_json(),
        "styles": node.styles.to_json(),
        "children": node.children.iter().map(json_node).collect::<Vec<_>>(),
    })
}

// ── The parser ────────────────────────────────────────────────────────────

/// TS `EOF_TOKEN` fallback for `peek()` beyond the end.
fn eof_token() -> Token {
    Token {
        token_type: TokenType::Eof,
        value: String::new(),
        start: 0,
        end: 0,
        error: None,
    }
}

struct P {
    tokens: Vec<Token>,
    current: usize,
}

impl P {
    fn peek(&self) -> Token {
        self.tokens.get(self.current).cloned().unwrap_or_else(eof_token)
    }

    fn peek_at(&self, offset: usize) -> Token {
        self.tokens.get(self.current + offset).cloned().unwrap_or_else(eof_token)
    }

    /// TS `advance()`: never past the end; returns the consumed token.
    fn advance(&mut self) -> Token {
        if !self.is_at_end() {
            self.current += 1;
        }
        self.tokens
            .get(self.current.saturating_sub(1))
            .cloned()
            .unwrap_or_else(eof_token)
    }

    fn is_at_end(&self) -> bool {
        self.current >= self.tokens.len() || self.peek().token_type == TokenType::Eof
    }
}

/// The diagnostics pusher (only code + range are part of the contract).
struct Diag {
    out: Vec<DiagnosticInfo>,
}

impl Diag {
    fn push(&mut self, code: &'static str, tok: &Token) {
        self.out.push(DiagnosticInfo { code, start: tok.start, end: tok.end });
    }
}

/// The full parse over pre-tokenized content (TS `new Parser(tokens).parse()`).
pub fn parse_tokens(tokens: &[Token]) -> ParseResult {
    let mut p = P { tokens: tokens.to_vec(), current: 0 };
    let mut diag = Diag { out: Vec::new() };

    // Lexical errors first (TS scans every token).
    for tok in p.tokens.iter() {
        if tok.token_type != TokenType::Error {
            continue;
        }
        match tok.error {
            Some(TokenErrorKind::UnterminatedString) => diag.push(LANG_UNTERMINATED_STRING, tok),
            Some(TokenErrorKind::UnexpectedToken) => diag.push(LANG_UNEXPECTED_TOKEN, tok),
            None => {}
        }
    }

    let mut result = ParseResult::default();
    let mut found_component = false;
    let mut found_render = false;
    let mut saw_top_level_error = false;

    while !p.is_at_end() {
        let tok = p.peek();
        if tok.token_type == TokenType::Error {
            p.current += 1;
            continue;
        }

        if tok.token_type == TokenType::Keyword && tok.value == "component" {
            if found_component {
                diag.push(LANG_UNEXPECTED_TOKEN, &tok);
            }
            found_component = true;
            p.current += 1; // consume `component`
            parse_component(&mut p, &mut diag, &mut result, &mut found_render);
        } else if tok.token_type == TokenType::Identifier && tok.value == "page" {
            if found_component {
                diag.push(LANG_UNEXPECTED_TOKEN, &tok);
            }
            found_component = true;
            result.component_name = Some("Page".to_string());
            found_render = true;
            p.current += 1; // consume `page`
            parse_render_body(&mut p, &mut diag, &mut result);
        } else if !found_component
            && !saw_top_level_error
            && (is_element_start_token(&tok) || tok.value == "if" || tok.value == "for")
        {
            // GAP-LANG-02: the bare entry.
            found_component = true;
            found_render = true;
            result.component_name = Some("Page".to_string());
            match tok.value.as_str() {
                "if" => {
                    if let Some(node) = parse_if_directive(&mut p, &mut diag, 0) {
                        result.root = Some(node);
                    }
                }
                "for" => {
                    if let Some(node) = parse_for_directive(&mut p, &mut diag, 0) {
                        result.root = Some(node);
                    }
                }
                _ => result.root = Some(parse_element(&mut p, &mut diag, 0)),
            }
        } else {
            saw_top_level_error = true;
            diag.push(LANG_UNEXPECTED_TOKEN, &tok);
            p.current += 1;
        }
    }

    if !found_component {
        diag.out.push(DiagnosticInfo { code: LANG_UNEXPECTED_TOKEN, start: 0, end: 0 });
    } else if !found_render {
        diag.out.push(DiagnosticInfo { code: LANG_MALFORMED_BLOCK, start: 0, end: 0 });
    }

    // TS dedupe: `${code}:${primary.start}:${primary.end}`, first wins.
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for d in diag.out.drain(..) {
        let key = format!("{}:{}:{}", d.code, d.start, d.end);
        if seen.insert(key) {
            out.push(d);
        }
    }
    result.diagnostics = out;
    result
}

/// The component body: its name was already consumed; props then body.
fn parse_component(p: &mut P, diag: &mut Diag, result: &mut ParseResult, found_render: &mut bool) {
    let name_tok = p.peek();
    if name_tok.token_type == TokenType::Identifier {
        result.component_name = Some(name_tok.value.clone());
        p.current += 1;
    } else {
        diag.push(LANG_UNEXPECTED_TOKEN, &p.peek());
    }

    if p.peek().token_type == TokenType::LParen {
        p.current += 1;
        while !p.is_at_end() && p.peek().token_type != TokenType::RParen {
            let prop_tok = p.peek();
            if prop_tok.token_type == TokenType::Identifier {
                let name = prop_tok.value.clone();
                p.current += 1;
                let mut default_value = None;
                let sep = p.peek().token_type;
                if sep == TokenType::Colon || sep == TokenType::Equals {
                    p.current += 1;
                    let val_tok = p.peek();
                    default_value = Some(consume_value(p, &val_tok));
                }
                result.props.push(ComponentProp { name, default_value });
            } else {
                p.current += 1;
            }
            if p.peek().token_type == TokenType::Comma {
                p.current += 1;
            }
        }
        if p.peek().token_type == TokenType::RParen {
            p.current += 1;
        }
    }

    if p.peek().token_type != TokenType::LBrace {
        return;
    }
    p.current += 1;
    while !p.is_at_end() && p.peek().token_type != TokenType::RBrace {
        let body_tok = p.peek();
        if body_tok.token_type == TokenType::Error {
            p.current += 1;
            continue;
        }
        if body_tok.token_type == TokenType::Keyword && body_tok.value == "state" {
            p.current += 1;
            parse_state(p, result);
            continue;
        }
        if body_tok.token_type == TokenType::Keyword && body_tok.value == "render" {
            if *found_render {
                diag.push(LANG_MALFORMED_BLOCK, &body_tok);
            }
            *found_render = true;
            p.current += 1;
            parse_render_body(p, diag, result);
            continue;
        }
        diag.push(LANG_UNEXPECTED_TOKEN, &body_tok);
        p.current += 1;
    }
    if p.peek().token_type == TokenType::RBrace {
        p.current += 1;
    } else {
        diag.push(LANG_MISSING_DELIMITER, &p.peek());
    }
}

/// `state x = <v>` / `state x = load("<url>")`.
fn parse_state(p: &mut P, result: &mut ParseResult) {
    let name_tok = p.peek();
    if name_tok.token_type != TokenType::Identifier {
        return;
    }
    let name = name_tok.value.clone();
    p.current += 1;

    let sep = p.peek().token_type;
    let mut initial_value = AttrValue::Str(String::new());
    let mut load_url: Option<String> = None;
    if sep == TokenType::Equals || sep == TokenType::Colon {
        p.current += 1;
        let next = p.peek();
        if next.token_type == TokenType::Identifier && next.value == "load" {
            let call_tok = next.clone();
            p.current += 1;
            if p.peek().token_type != TokenType::LParen {
                diag_load(p, result, LANG_MISSING_DELIMITER, &call_tok);
            } else {
                p.current += 1;
                let url_tok = p.peek();
                if url_tok.token_type == TokenType::String {
                    load_url = Some(unescape_nova_string(&url_tok.value));
                    p.current += 1;
                } else {
                    diag_load(p, result, LANG_INVALID_PROPERTY_VALUE, &call_tok);
                }
                if p.peek().token_type == TokenType::RParen {
                    p.current += 1;
                }
            }
        } else {
            let val_tok = next.clone();
            initial_value = consume_value(p, &val_tok);
        }
    }

    result.state.push(match load_url {
        Some(url) => ComponentState {
            name,
            initial_value: AttrValue::Str(String::new()),
            load: Some(url),
        },
        None => ComponentState { name, initial_value, load: None },
    });
}

/// The two `load` diagnostics anchor at the `load` token.
fn diag_load(p: &mut P, result: &mut ParseResult, code: &'static str, call_tok: &Token) {
    let _ = p;
    result.diagnostics.push(DiagnosticInfo {
        code,
        start: call_tok.start,
        end: call_tok.end,
    });
}

/// TS value consumption rules: STRING, NUMBER, `true`/`false`, IDENTIFIER;
/// an invalid value token is left in place and yields "".
fn consume_value(p: &mut P, val_tok: &Token) -> AttrValue {
    match val_tok.token_type {
        TokenType::String => {
            p.current += 1;
            AttrValue::Str(unescape_nova_string(&val_tok.value))
        }
        TokenType::Number => {
            p.current += 1;
            match ts_parse_number(&val_tok.value) {
                Some(n) => AttrValue::Num(n),
                None => AttrValue::Str(val_tok.value.clone()),
            }
        }
        _ if val_tok.value == "true" => {
            p.current += 1;
            AttrValue::Bool(true)
        }
        _ if val_tok.value == "false" => {
            p.current += 1;
            AttrValue::Bool(false)
        }
        TokenType::Identifier => {
            p.current += 1;
            AttrValue::Str(val_tok.value.clone())
        }
        _ => AttrValue::Str(String::new()),
    }
}

/// The `render { ... }` body (also used for `page { ... }`).
fn parse_render_body(p: &mut P, diag: &mut Diag, result: &mut ParseResult) {
    if p.peek().token_type != TokenType::LBrace {
        diag.push(LANG_MISSING_DELIMITER, &p.peek());
        return;
    }
    p.current += 1;
    let peek_tok = p.peek();
    if peek_tok.token_type == TokenType::RBrace {
        diag.push(LANG_MALFORMED_BLOCK, &peek_tok);
        p.current += 1;
    } else if peek_tok.token_type == TokenType::Error {
        p.current += 1;
    } else if is_element_start_token(&peek_tok) {
        result.root = Some(parse_element(p, diag, 0));
        if p.peek().token_type == TokenType::RBrace {
            p.current += 1;
        } else {
            diag.push(LANG_MISSING_DELIMITER, &p.peek());
        }
    } else if peek_tok.value == "if" {
        if let Some(node) = parse_if_directive(p, diag, 0) {
            result.root = Some(node);
        }
        if p.peek().token_type == TokenType::RBrace {
            p.current += 1;
        }
    } else if peek_tok.value == "for" {
        if let Some(node) = parse_for_directive(p, diag, 0) {
            result.root = Some(node);
        }
        if p.peek().token_type == TokenType::RBrace {
            p.current += 1;
        }
    } else {
        diag.push(LANG_INVALID_NESTING, &peek_tok);
        p.current += 1;
    }
}

fn parse_element(p: &mut P, diag: &mut Diag, depth: usize) -> ElementNode {
    let peek_tok = p.peek();
    if depth > MAX_PARSE_DEPTH {
        diag.push(LANG_MALFORMED_BLOCK, &peek_tok);
        let tok = p.advance();
        return ElementNode {
            id: format!("{}-{}", tok.value, tok.start),
            tag: if tok.value.is_empty() { "view".into() } else { tok.value.clone() },
            ..Default::default()
        };
    }

    let tok = p.advance();
    let alias = tag_alias(&tok.value);
    let tag = alias.unwrap_or(&tok.value).to_string();
    let mut node = ElementNode {
        id: format!("{}-{}", tag, tok.start),
        tag: tag.clone(),
        ..Default::default()
    };
    // `h1(level: 2)` heading aliases carry their level in the tag name.
    if alias == Some("heading") && tok.value != "h2" {
        node.attributes.set(
            "level".into(),
            AttrValue::Str(tok.value[1..2].to_string()),
        );
    }

    if p.peek().token_type == TokenType::LParen {
        parse_attributes(p, diag, &mut node, &tag);
    }

    // Positional shorthand outside the parentheses: `text "Hello"`.
    if p.peek().token_type == TokenType::String {
        if let Some(content_attr) = positional_attr(&tag) {
            if node.attributes.get(content_attr).is_some() {
                diag.push(LANG_INVALID_PROPERTY_VALUE, &p.peek());
            } else {
                let val_tok = p.advance();
                node.attributes
                    .set(content_attr.to_string(), AttrValue::Str(unescape_nova_string(&val_tok.value)));
            }
        }
    }

    // Children block.
    if p.peek().token_type == TokenType::LBrace {
        let block_start = p.peek().start;
        p.current += 1;
        parse_children_body(p, diag, &mut node, &tag, depth, true);
        if p.peek().token_type == TokenType::RBrace {
            p.current += 1;
        } else {
            diag.push(LANG_MISSING_DELIMITER, &p.peek());
        }
        if !node.children.is_empty() && is_void_element(&tag) {
            diag.out.push(DiagnosticInfo {
                code: LANG_INVALID_NESTING,
                start: block_start,
                end: block_start,
            });
        }
    }

    node
}

/// The parenthesized attribute list.
fn parse_attributes(p: &mut P, diag: &mut Diag, node: &mut ElementNode, tag: &str) {
    p.current += 1; // consume '('
    while !p.is_at_end() && p.peek().token_type != TokenType::RParen {
        if p.peek().token_type == TokenType::Error {
            p.current += 1;
            continue;
        }
        // Positional content shorthand inside the parens.
        if p.peek().token_type == TokenType::String {
            let str_tok = p.peek();
            let positional = positional_attr(tag);
            match positional {
                Some(attr) if node.attributes.get(attr).is_none() => {
                    p.current += 1;
                    node.attributes
                        .set(attr.to_string(), AttrValue::Str(unescape_nova_string(&str_tok.value)));
                }
                Some(_) => diag.push(LANG_INVALID_PROPERTY_VALUE, &str_tok),
                None => diag.push(LANG_INVALID_PROPERTY_VALUE, &str_tok),
            }
            p.current += 1;
            if p.peek().token_type == TokenType::Comma {
                p.current += 1;
            }
            continue;
        }

        let key_tok = p.peek();
        if key_tok.token_type != TokenType::Identifier && key_tok.token_type != TokenType::Keyword {
            diag.push(LANG_UNEXPECTED_TOKEN, &key_tok);
            p.current += 1;
            continue;
        }
        p.current += 1; // consume key

        let sep = p.peek().token_type;
        if sep != TokenType::Colon && sep != TokenType::Equals {
            diag.push(LANG_MISSING_DELIMITER, &p.peek());
            // Resynchronize to the next delimiter without eating ')' or '{'.
            while !p.is_at_end()
                && p.peek().token_type != TokenType::Comma
                && p.peek().token_type != TokenType::RParen
                && p.peek().token_type != TokenType::LBrace
            {
                p.current += 1;
            }
            if p.peek().token_type == TokenType::Comma {
                p.current += 1;
            }
            if p.peek().token_type == TokenType::LBrace {
                break;
            }
            continue;
        }
        p.current += 1; // consume ':' or '='

        if p.peek().token_type == TokenType::Error {
            p.current += 1;
            if p.peek().token_type == TokenType::Comma {
                p.current += 1;
            }
            continue;
        }

        let val_tok = p.peek();
        if val_tok.token_type != TokenType::String
            && val_tok.token_type != TokenType::Number
            && val_tok.token_type != TokenType::Identifier
        {
            diag.push(LANG_INVALID_PROPERTY_VALUE, &val_tok);
            p.current += 1;
        } else {
            let value_text;
            {
                if val_tok.token_type == TokenType::Identifier {
                    p.current += 1;
                    let mut text = val_tok.value.clone();
                    let mut dotted = Vec::new();
                    while p.peek().token_type == TokenType::Dot
                        && p.peek_at(1).token_type == TokenType::Identifier
                    {
                        p.current += 1;
                        let part = p.advance();
                        dotted.push(part.value.clone());
                    }
                    for part in dotted {
                        text.push('.');
                        text.push_str(&part);
                    }
                    value_text = text;
                } else {
                    value_text = val_tok.value.clone();
                    p.current += 1;
                }
            }

            // Duplicate attribute or style property.
            let is_style = key_tok.value.starts_with("style_") && key_tok.value.len() > 6;
            let style_prop = if is_style { key_tok.value[6..].to_string() } else { String::new() };
            let already_exists = if is_style {
                node.styles.get(&style_prop).is_some()
            } else {
                node.attributes.get(&key_tok.value).is_some()
            };
            if already_exists {
                diag.push(LANG_UNEXPECTED_TOKEN, &key_tok);
            }

            // Raw `style` is forbidden; the diagnostic fires, nothing stores.
            if key_tok.value == "style" {
                diag.out.push(DiagnosticInfo {
                    code: LANG_INVALID_PROPERTY_VALUE,
                    start: key_tok.start,
                    end: val_tok.end,
                });
            }

            let attr_value = match val_tok.token_type {
                TokenType::String => AttrValue::Str(unescape_nova_string(&val_tok.value)),
                TokenType::Number => match ts_parse_number(&val_tok.value) {
                    Some(n) => AttrValue::Num(n),
                    None => AttrValue::Str(val_tok.value.clone()),
                },
                _ if value_text == "true" => AttrValue::Bool(true),
                _ if value_text == "false" => AttrValue::Bool(false),
                _ => AttrValue::Str(value_text.clone()),
            };

            if is_style {
                // TS: booleans stringify; everything else stores as-is.
                let style_value = match &attr_value {
                    AttrValue::Bool(true) => AttrValue::Str("true".into()),
                    AttrValue::Bool(false) => AttrValue::Str("false".into()),
                    other => other.clone(),
                };
                node.styles.set(style_prop, style_value);
            } else if key_tok.value != "style" {
                node.attributes.set(key_tok.value.clone(), attr_value);
            }
        }

        if p.peek().token_type == TokenType::Comma {
            p.current += 1;
        } else if p.peek().token_type != TokenType::RParen && !p.is_at_end() {
            diag.push(LANG_MISSING_DELIMITER, &p.peek());
        }
    }

    if p.peek().token_type == TokenType::RParen {
        p.current += 1;
    } else {
        diag.push(LANG_MISSING_DELIMITER, &p.peek());
    }
}

/// Shared child-walk for element/if/for children blocks (also used for the
/// tolerant `else { }` body with `report_unexpected = false`).
fn parse_children_body(
    p: &mut P,
    diag: &mut Diag,
    node: &mut ElementNode,
    owner_tag: &str,
    depth: usize,
    report_unexpected: bool,
) {
    while !p.is_at_end() && p.peek().token_type != TokenType::RBrace {
        let child_tok = p.peek();
        if child_tok.token_type == TokenType::Error {
            p.current += 1;
            continue;
        }
        if is_element_start_token(&child_tok) {
            node.children.push(parse_element(p, diag, depth + 1));
        } else if child_tok.value == "if" {
            if let Some(child) = parse_if_directive(p, diag, depth + 1) {
                node.children.push(child);
            }
        } else if child_tok.value == "for" {
            if let Some(child) = parse_for_directive(p, diag, depth + 1) {
                node.children.push(child);
            }
        } else {
            if report_unexpected {
                diag.push(LANG_INVALID_NESTING, &child_tok);
            }
            p.current += 1;
        }
    }
    let _ = owner_tag;
}

/// `if (cond) { ... }` (+ optional `else` / else-if).
fn parse_if_directive(p: &mut P, diag: &mut Diag, depth: usize) -> Option<ElementNode> {
    let if_tok = p.advance(); // consume `if`

    let had_lparen = p.peek().token_type == TokenType::LParen;
    if !had_lparen {
        diag.push(LANG_MISSING_DELIMITER, &p.peek());
    } else {
        p.current += 1;
    }

    let mut cond_parts: Vec<String> = Vec::new();
    let mut paren_depth = if had_lparen { 1 } else { 0 };
    while !p.is_at_end() && paren_depth > 0 {
        let t = p.peek();
        if t.token_type == TokenType::LParen {
            paren_depth += 1;
            cond_parts.push("(".into());
            p.current += 1;
        } else if t.token_type == TokenType::RParen {
            paren_depth -= 1;
            if paren_depth == 0 {
                p.current += 1;
                break;
            }
            cond_parts.push(")".into());
            p.current += 1;
        } else {
            cond_parts.push(condition_part(&t));
            p.current += 1;
        }
    }

    let condition = join_expression_parts(cond_parts);
    let mut if_node = ElementNode {
        id: format!("if-{}", if_tok.start),
        tag: "if".into(),
        ..Default::default()
    };
    if_node.attributes.set("condition".into(), AttrValue::Str(condition));

    if p.peek().token_type != TokenType::LBrace {
        diag.push(LANG_MISSING_DELIMITER, &p.peek());
        return Some(if_node);
    }

    p.current += 1;
    parse_children_body(p, diag, &mut if_node, "if", depth, true);
    if p.peek().token_type == TokenType::RBrace {
        p.current += 1;
    }

    // Optional `else` branch.
    if !p.is_at_end() && p.peek().value == "else" {
        let else_tok = p.advance();
        let mut else_node = ElementNode {
            id: format!("else-{}", else_tok.start),
            tag: "else".into(),
            ..Default::default()
        };
        if !p.is_at_end() && p.peek().value == "if" {
            if let Some(else_if_node) = parse_if_directive(p, diag, depth + 1) {
                else_node.children.push(else_if_node);
            }
            if_node.children.push(else_node);
        } else if p.peek().token_type == TokenType::LBrace {
            p.current += 1;
            parse_children_body(p, diag, &mut else_node, "else", depth, false);
            if p.peek().token_type == TokenType::RBrace {
                p.current += 1;
            }
            if_node.children.push(else_node);
        }
    }

    Some(if_node)
}

/// `for (var in collection, option: "v") { ... }`.
fn parse_for_directive(p: &mut P, diag: &mut Diag, depth: usize) -> Option<ElementNode> {
    let for_tok = p.advance();

    let had_lparen = p.peek().token_type == TokenType::LParen;
    if !had_lparen {
        diag.push(LANG_MISSING_DELIMITER, &p.peek());
    } else {
        p.current += 1;
    }

    // Loop variables until `in` or `)`.
    let mut loop_vars: Vec<String> = Vec::new();
    while !p.is_at_end() && p.peek().value != "in" && p.peek().token_type != TokenType::RParen {
        if p.peek().token_type != TokenType::Comma {
            loop_vars.push(p.peek().value.clone());
        }
        p.current += 1;
    }
    let each_var = if loop_vars.is_empty() {
        "item".to_string()
    } else {
        loop_vars.join(" ")
    };

    if p.peek().value == "in" {
        p.current += 1;
    } else {
        diag.push(LANG_MISSING_DELIMITER, &p.peek());
    }

    // Collect the collection expression until the matching ')' (nested parens
    // tracked); a top-level comma starts a new section for loop options.
    let mut sections: Vec<Vec<String>> = vec![Vec::new()];
    let mut in_depth = if had_lparen { 1 } else { 0 };
    while !p.is_at_end() && in_depth > 0 {
        let t = p.peek();
        if t.token_type == TokenType::LParen {
            in_depth += 1;
            sections.last_mut().unwrap().push("(".into());
            p.current += 1;
        } else if t.token_type == TokenType::RParen {
            in_depth -= 1;
            if in_depth == 0 {
                p.current += 1;
                break;
            }
            sections.last_mut().unwrap().push(")".into());
            p.current += 1;
        } else if t.token_type == TokenType::Comma && in_depth == 1 {
            sections.push(Vec::new());
            p.current += 1;
        } else {
            sections.last_mut().unwrap().push(condition_part(&t));
            p.current += 1;
        }
    }

    // Options: TS pushes non-option sections into the live `collectionParts`
    // (== sections[0]), so a stray `for (x in a, b)` folds the section text
    // back into the collection expression before the join.
    let mut option_values: Vec<(String, String)> = Vec::new();
    for section_index in 1..sections.len() {
        let section_text = sections[section_index].join(" ").trim().to_string();
        match parse_for_option(&section_text) {
            Some(option) => option_values.push(option),
            None => {
                sections[0].push(",".into());
                sections[0].push(section_text);
            }
        }
    }
    let in_expr = join_expression_parts(sections[0].clone());

    let mut for_node = ElementNode {
        id: format!("for-{}", for_tok.start),
        tag: "for".into(),
        ..Default::default()
    };
    for_node.attributes.set("each".into(), AttrValue::Str(each_var));
    for_node.attributes.set("in".into(), AttrValue::Str(in_expr));
    for (key, value) in option_values {
        for_node.attributes.set(key, AttrValue::Str(value));
    }

    if p.peek().token_type != TokenType::LBrace {
        diag.push(LANG_MISSING_DELIMITER, &p.peek());
        return Some(for_node);
    }

    p.current += 1;
    parse_children_body(p, diag, &mut for_node, "for", depth, true);
    if p.peek().token_type == TokenType::RBrace {
        p.current += 1;
    }

    Some(for_node)
}

/// `/^([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(.+)$/` + option whitelist + quote unwrap.
fn parse_for_option(option_text: &str) -> Option<(String, String)> {
    let colon = option_text.find(':')?;
    let key = option_text[..colon].trim_end();
    if key.is_empty()
        || !(key.chars().next().map(|c| c.is_ascii_alphabetic() || c == '_').unwrap_or(false)
            && key.chars().all(|c| c.is_ascii_alphanumeric() || c == '_'))
    {
        return None;
    }
    let value = option_text[colon + 1..].trim().to_string();
    if value.is_empty() {
        return None; // TS regex requires `.+`
    }
    if !NOVA_FOR_OPTIONS.contains(&key) {
        // TS: anything else stays part of the collection expression.
        return None;
    }
    let unwrapped = if value.len() >= 2
        && ((value.starts_with('"') && value.ends_with('"')) || (value.starts_with('\'') && value.ends_with('\'')))
    {
        value[1..value.len() - 1].to_string()
    } else {
        value
    };
    Some((key.to_string(), unwrapped))
}

/// TS `conditionPart`: strings requote escaped.
fn condition_part(t: &Token) -> String {
    if t.token_type == TokenType::String {
        return format!("\"{}\"", escape_nova_string(&unescape_nova_string(&t.value)));
    }
    t.value.clone()
}
