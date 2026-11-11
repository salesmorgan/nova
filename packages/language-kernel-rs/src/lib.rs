//! The .nv tokenizer + parser, ported 1:1 from
//! `packages/language/src/index.ts` (`class Tokenizer` / `class Parser`).
//! Token and AST shapes, UTF-16 offsets and the `NOVA-LANG-*` diagnostic
//! `(code, start, end)` stream must be byte-identical to the TypeScript
//! kernel - the parity suite (Rust `#[cfg(test)]` here on the TS side in
//! `tests/parity.test.ts`) is the gate for that. The parser module reads the
//! tokenizer in this crate to keep the pipeline dependency-free.

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TokenType {
    Keyword,
    Identifier,
    String,
    Number,
    LBrace,
    RBrace,
    LParen,
    RParen,
    Colon,
    Comma,
    Equals,
    Operator,
    Dot,
    Error,
    Eof,
}

impl TokenType {
    pub fn as_str(&self) -> &'static str {
        match self {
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
}

/// The `error` field of TS tokens (`None` = not an error token).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TokenErrorKind {
    UnterminatedString,
    UnexpectedToken,
}

impl TokenErrorKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            TokenErrorKind::UnterminatedString => "UNTERMINATED_STRING",
            TokenErrorKind::UnexpectedToken => "UNEXPECTED_TOKEN",
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct Token {
    pub token_type: TokenType,
    pub value: String,
    /** UTF-16 code-unit offsets, like the TS tokenizer reports. */
    pub start: usize,
    pub end: usize,
    pub error: Option<TokenErrorKind>,
}

impl Token {
    fn new(token_type: TokenType, value: String, start: usize, end: usize) -> Self {
        Token { token_type, value, start, end, error: None }
    }

    fn error(token_type: TokenType, value: String, start: usize, end: usize, kind: TokenErrorKind) -> Self {
        Token { token_type, value, start, end, error: Some(kind) }
    }
}

/// Keyword set - the exact list from the TS tokenizer.
pub const KEYWORDS: [&str; 12] = [
    "component", "render", "state", "style", "view", "text", "button", "image", "if", "else", "for", "in",
];

/// TS `/^\p{L}$/u` on `code >= 0x80` code points (ASCII is handled inline).
fn is_unicode_letter(ch: char) -> bool {
    !ch.is_ascii() && ch.is_alphabetic()
}

/// TS `/^[\p{L}\p{N}]$/u` on `c >= 0x80`.
fn is_unicode_letter_or_digit(ch: char) -> bool {
    !ch.is_ascii() && (ch.is_alphabetic() || ch.is_numeric())
}

fn char_units(c: char) -> usize {
    if c > '\u{FFFF}' {
        2
    } else {
        1
    }
}


/// The tokenizer over a `.nv` source. Invariants kept identical to the TS
/// version: token order/types, string escape handling (including the CRLF
/// line continuation), the negative-number rule (`-` + digit or `-*.digit`),
/// multi-character-operators-before-single (`==` never becomes two `=`) and
/// the two `ERROR` kinds with the same string values as TS.
pub struct Tokenizer<'a> {
    src: &'a str,
}

impl<'a> Tokenizer<'a> {
    pub fn new(src: &'a str) -> Self {
        Tokenizer { src }
    }

    pub fn tokenize(&self) -> Vec<Token> {
        let chars: Vec<char> = self.src.chars().collect();
        let len = chars.len();
        // Char index -> UTF-16 offset map (the TS version counts UTF-16 units).
        let mut utf16_offsets = Vec::with_capacity(len + 1);
        {
            let mut acc = 0usize;
            for c in chars.iter() {
                utf16_offsets.push(acc);
                acc += char_units(*c);
            }
            utf16_offsets.push(acc);
        }
        let tokens = &mut Vec::new();
        let mut i = 0usize;
        let mut pos = 0usize; // UTF-16 offset of chars[i]

        // UTF-16 unit offset -> char index (O(1) slicing below; the naive
        // alternative rescans the source per token and goes quadratic).
        let total_units = *utf16_offsets.last().expect("non-empty");
        let mut unit_to_char = vec![0usize; total_units + 1];
        unit_to_char[total_units] = len;
        for ci in 0..len {
            let end = utf16_offsets[ci + 1];
            let start_units = utf16_offsets[ci];
            unit_to_char[start_units..end.min(total_units)].fill(ci);
        }
        let slice_u16 = |from: usize, to: usize| -> String {
            let a = unit_to_char[from.min(total_units)];
            let b = if to >= total_units { len } else { unit_to_char[to] };
            if a >= b {
                String::new()
            } else {
                chars[a..b].iter().collect()
            }
        };

        while i < len {
            let cur = chars[i];
            let code = cur as u32;

            // Whitespace: space (32), \t (9), \n (10), \r (13)
            if code == 32 || code == 9 || code == 10 || code == 13 {
                i += 1;
                pos = utf16_offsets[i];
                continue;
            }

            // Single line comments: //
            if code == 47 && i + 1 < len && chars[i + 1] as u32 == 47 {
                i += 2;
                while i < len && chars[i] != '\n' && chars[i] != '\r' {
                    i += 1;
                }
                pos = utf16_offsets[i];
                continue;
            }

            // Multi-character operators first: == != >= <= && |
            if i + 1 < len {
                let next = chars[i + 1] as u32;
                let is_op2 = (code == 61 && next == 61)
                    || (code == 33 && next == 61)
                    || (code == 62 && next == 61)
                    || (code == 60 && next == 61)
                    || (code == 38 && next == 38)
                    || (code == 124 && next == 124);
                if is_op2 {
                    let value: String = chars[i..i + 2].iter().collect();
                    tokens.push(Token::new(TokenType::Operator, value, pos, pos + 2));
                    i += 2;
                    pos = utf16_offsets[i];
                    continue;
                }
            }
            if code == 33 || code == 60 || code == 62 {
                let start = pos;
                i += 1;
                pos = utf16_offsets[i];
                tokens.push(Token::new(TokenType::Operator, (chars[i - 1]).to_string(), start, pos));
                continue;
            }

            // Delimiters (TS increments pos through the same single unit).
            if code == 123 {
                tokens.push(Token::new(TokenType::LBrace, "{".into(), pos, pos + 1));
                i += 1;
                pos = utf16_offsets[i];
                continue;
            }
            if code == 125 {
                tokens.push(Token::new(TokenType::RBrace, "}".into(), pos, pos + 1));
                i += 1;
                pos = utf16_offsets[i];
                continue;
            }
            if code == 40 {
                tokens.push(Token::new(TokenType::LParen, "(".into(), pos, pos + 1));
                i += 1;
                pos = utf16_offsets[i];
                continue;
            }
            if code == 41 {
                tokens.push(Token::new(TokenType::RParen, ")".into(), pos, pos + 1));
                i += 1;
                pos = utf16_offsets[i];
                continue;
            }
            if code == 58 {
                tokens.push(Token::new(TokenType::Colon, ":".into(), pos, pos + 1));
                i += 1;
                pos = utf16_offsets[i];
                continue;
            }
            if code == 44 {
                tokens.push(Token::new(TokenType::Comma, ",".into(), pos, pos + 1));
                i += 1;
                pos = utf16_offsets[i];
                continue;
            }
            if code == 61 {
                tokens.push(Token::new(TokenType::Equals, "=".into(), pos, pos + 1));
                i += 1;
                pos = utf16_offsets[i];
                continue;
            }
            if code == 46 {
                tokens.push(Token::new(TokenType::Dot, ".".into(), pos, pos + 1));
                i += 1;
                pos = utf16_offsets[i];
                continue;
            }

            // Strings: '"' (34) or "'" (39)
            if code == 34 || code == 39 {
                let quote_char = cur;
                let start = pos;
                i += 1;
                pos = utf16_offsets[i];
                let content_start = pos;
                while i < len {
                    let c = chars[i];
                    if c == '\n' || c == '\r' {
                        break; // unterminated across a line break (CR or LF)
                    }
                    if c as u32 == 92 {
                        // backslash escape: \" \' \\ or the CRLF continuation
                        if i + 1 >= len {
                            i = len;
                            pos = utf16_offsets[i];
                            break;
                        }
                        if chars[i + 1] == '\r' && i + 2 < len && chars[i + 2] == '\n' {
                            i += 3;
                        } else {
                            i += 2;
                        }
                        pos = utf16_offsets[i];
                        continue;
                    }
                    if c == quote_char {
                        break;
                    }
                    i += 1;
                    pos = utf16_offsets[i];
                }
                let is_terminated = i < len && chars[i] == quote_char;
                let value = slice_u16(content_start, pos);
                if is_terminated {
                    i += 1; // closing quote
                    pos = utf16_offsets[i];
                    tokens.push(Token::new(TokenType::String, value, start, pos));
                } else {
                    tokens.push(Token::error(TokenType::Error, value, start, pos, TokenErrorKind::UnterminatedString));
                }
                continue;
            }

            // Identifiers / keywords
            let is_alpha_or_unicode = (97..=122).contains(&code)
                || (65..=90).contains(&code)
                || code == 95
                || is_unicode_letter(cur);
            if is_alpha_or_unicode {
                let start = pos;
                i += 1; // `i` is a char index; pos moves in UTF-16 units
                while i < len {
                    let c = chars[i];
                    let cc = c as u32;
                    if (97..=122).contains(&cc)
                        || (65..=90).contains(&cc)
                        || (48..=57).contains(&cc)
                        || cc == 95
                        || cc == 45
                        || is_unicode_letter_or_digit(c)
                    {
                        i += 1;
                    } else {
                        break;
                    }
                }
                pos = utf16_offsets[i];
                let value = slice_u16(start, pos);
                let token_type = if KEYWORDS.contains(&value.as_str()) {
                    TokenType::Keyword
                } else {
                    TokenType::Identifier
                };
                tokens.push(Token::new(token_type, value, start, pos));
                continue;
            }

            // Numbers: digits, or a negative number (`-` + digit or `-` + `.digit`)
            let is_digit = (48..=57).contains(&code);
            let is_negative_number = code == 45
                && i + 1 < len
                && {
                    let n = chars[i + 1] as u32;
                    (48..=57).contains(&n)
                        || (n == 46 && i + 2 < len && (48..=57).contains(&(chars[i + 2] as u32)))
                };
            if is_digit || is_negative_number {
                let start = pos;
                if code == 45 {
                    i += 1;
                }
                let mut has_dot = false;
                while i < len {
                    let c = chars[i] as u32;
                    if (48..=57).contains(&c) {
                        i += 1;
                    } else if c == 46 && !has_dot {
                        has_dot = true;
                        i += 1;
                    } else {
                        break;
                    }
                }
                pos = utf16_offsets[i];
                let value = slice_u16(start, pos);
                tokens.push(Token::new(TokenType::Number, value, start, pos));
                continue;
            }

            // Unknown character -> ERROR / UNEXPECTED_TOKEN. A lone
            // surrogate half cannot exist in a Rust `String`, so an astral
            // character is one whole-char 2-unit ERROR token - the nearest
            // representable shape (documented drift for symbols outside
            // strings; strings themselves slice cleanly, see the corpus).
            let start = pos;
            let value = cur.to_string();
            let end = utf16_offsets[i + 1];
            i += 1;
            pos = end;
            tokens.push(Token::error(TokenType::Error, value, start, pos, TokenErrorKind::UnexpectedToken));
        }

        tokens.push(Token {
            token_type: TokenType::Eof,
            value: String::new(),
            start: pos,
            end: pos,
            error: None,
        });
        tokens.to_vec()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tokenize(src: &str) -> Vec<Token> {
        Tokenizer::new(src).tokenize()
    }

    fn types(src: &str) -> Vec<&'static str> {
        tokenize(src).iter().map(|t| t.token_type.as_str()).collect()
    }

    #[test]
    fn hello_component_tokens() {
        let ts = types("component App { render { view { text(content: \"hi\") } } }");
        assert_eq!(
            ts,
            vec![
                "KEYWORD", "IDENTIFIER", "LBRACE", "KEYWORD", "LBRACE", "KEYWORD", "LBRACE", "KEYWORD", "LPAREN",
                "IDENTIFIER", "COLON", "STRING", "RPAREN", "RBRACE", "RBRACE", "RBRACE", "EOF"
            ]
        );
    }

    #[test]
    fn operators_multi_character_first() {
        let t = tokenize("== != >= <= && || != = < >");
        let ops: Vec<&str> = t
            .iter()
            .filter(|x| x.token_type == TokenType::Operator)
            .map(|x| x.value.as_str())
            .collect();
        // A lone `=` is EQUALS (not OPERATOR); `!`, `<`, `>` are single OPERATORs.
        assert_eq!(ops, vec!["==", "!=", ">=", "<=", "&&", "||", "!=", "<", ">"]);
        assert!(t.iter().any(|x| x.token_type == TokenType::Equals));
    }

    #[test]
    fn numbers_and_negative_soaks_the_ts_rule() {
        // `3.75.12`: the second `.` stays DOT and `12` is a new NUMBER.
        let values: Vec<String> = tokenize("-2 -0.5 3.75.12")
            .iter()
            .filter(|x| x.token_type == TokenType::Number)
            .map(|x| x.value.clone())
            .collect();
        assert_eq!(values.iter().map(|v| v.as_str()).collect::<Vec<&str>>(), vec!["-2", "-0.5", "3.75", "12"]);
        assert!(tokenize("3.75.12").iter().any(|x| x.token_type == TokenType::Dot));
    }

    #[test]
    fn strings_with_escapes() {
        let t = tokenize("\"a\\\"b\" 'c,d'");
        assert_eq!(t[0].token_type, TokenType::String);
        assert_eq!(t[0].value, "a\\\"b");
        assert_eq!(t[1].value, "c,d");
    }

    #[test]
    fn unterminated_string_matches_ts_error_kind() {
        let t = tokenize("\"oops");
        assert_eq!(t[0].token_type, TokenType::Error);
        assert_eq!(t[0].error, Some(TokenErrorKind::UnterminatedString));
        assert_eq!(t[0].value, "oops");
    }

    #[test]
    fn unexpected_character_error_kind() {
        let t = tokenize("a @ b");
        let e = t.iter().find(|x| x.token_type == TokenType::Error).unwrap();
        assert_eq!(e.error, Some(TokenErrorKind::UnexpectedToken));
        assert_eq!(e.value, "@");
    }

    #[test]
    fn comments_are_skipped() {
        let t = types("component App { // comment stays out\n }");
        assert_eq!(t, vec!["KEYWORD", "IDENTIFIER", "LBRACE", "RBRACE", "EOF"]);
    }

    #[test]
    fn utf16_offsets_match_ts() {
        // Emoji are not `\p{L}` -> one UNEXPECTED_TOKEN error per emoji.
        // NOTE: each is 2 UTF-16 units wide, while the TS engine emits two
        // 1-unit surrogate-half errors (a lone half is not a valid Rust
        // `String` value, so the kernel keeps the whole char). Documented
        // drift; strings slice cleanly either way (see the TS-parity corpus
        // for emoji INSIDE strings, where the reusable shape matches).
        let t = tokenize("\u{1F9CA}\u{1F431}\"hi\"");
        assert_eq!(t[0].token_type, TokenType::Error);
        assert_eq!(t[0].start, 0);
        assert_eq!(t[0].end, 2);
        assert_eq!(t[1].token_type, TokenType::Error);
        assert_eq!(t[1].start, 2);
        assert_eq!(t[1].end, 4);
        assert_eq!(t[2].token_type, TokenType::String);
        assert_eq!(t[2].start, 4);
        assert_eq!(t[2].value, "hi");
        assert_eq!(t[2].end, 8);
    }

    #[test]
    fn keywords_and_identifiers() {
        assert_eq!(types("component for in")[0], "KEYWORD");
        assert_eq!(types("App2 my-var")[0], "IDENTIFIER");
    }

    // ── parser ────────────────────────────────────────────────────────────

    use crate::parser::{parse_tokens, AttrValue};

    fn parse(src: &str) -> crate::parser::ParseResult {
        let tokens = Tokenizer::new(src).tokenize();
        parse_tokens(&tokens)
    }

    fn diag_codes(src: &str) -> Vec<String> {
        parse(src).diagnostics.iter().map(|d| d.code.to_string()).collect()
    }

    #[test]
    fn parses_the_component_tree_with_attributes_and_children() {
        let r = parse("component App { render { view { text(content: \"hi\") button(label: \"go\") } } }");
        assert_eq!(r.component_name.as_deref(), Some("App"));
        let root = r.root.as_ref().unwrap();
        assert_eq!(root.tag, "view");
        assert_eq!(root.children.len(), 2);
        assert_eq!(
            root.children[0].attributes.get("content"),
            Some(&AttrValue::Str("hi".into()))
        );
        assert!(r.diagnostics.is_empty());
    }

    #[test]
    fn aliases_and_void_catalog() {
        let r = parse(
            "component App { render { view { image(src: \"a.png\") btn(label: \"go\") p \"hello\" } } }",
        );
        let root = r.root.unwrap();
        assert_eq!(root.tag, "view");
        assert_eq!(root.children[0].tag, "image");
        assert_eq!(root.children[1].tag, "button");
        assert_eq!(root.children[2].tag, "text");
        assert!(root.children[2]
            .attributes
            .get("content")
            .is_some());
        assert!(crate::parser::is_void_element("image"));
        assert!(!crate::parser::is_void_element("view"));
    }

    #[test]
    fn styles_and_raw_style_rejection() {
        let r = parse("component App { render { view(style_color: \"red\", style: \"x\") } }");
        let root = r.root.unwrap();
        assert_eq!(root.styles.get("color"), Some(&AttrValue::Str("red".into())));
        assert_eq!(
            r.diagnostics.iter().map(|d| d.code).collect::<Vec<_>>(),
            vec![crate::parser::LANG_INVALID_PROPERTY_VALUE]
        );
    }

    #[test]
    fn missing_component_and_render_diagnostics() {
        // Every top-level token mismatches (only the *bare entry* branch is
        // guarded by sawTopLevelError); + the final no-component diagnostic.
        let codes = diag_codes("state x = 1");
        assert_eq!(codes.len(), 5);
        assert!(codes.iter().all(|c| *c == crate::parser::LANG_UNEXPECTED_TOKEN));
        assert!(diag_codes("component App { }")
            .iter()
            .any(|c| *c == crate::parser::LANG_MALFORMED_BLOCK));
    }

    #[test]
    fn empty_render_and_missing_braces() {
        let codes = diag_codes("component App { render { } }");
        assert!(codes.contains(&crate::parser::LANG_MALFORMED_BLOCK.to_string()));

        let codes = diag_codes("component App { render { view { } }");
        assert!(codes.contains(&crate::parser::LANG_MISSING_DELIMITER.to_string()));
    }

    #[test]
    fn duplicate_attributes_and_missing_delimiters() {
        let r = parse("component App { render { view(label: \"a\", label: \"b\") } }");
        assert!(r
            .diagnostics
            .iter()
            .any(|d| d.code == crate::parser::LANG_UNEXPECTED_TOKEN));

        let r = parse("component App { render { view(content x) } }");
        assert!(r
            .diagnostics
            .iter()
            .any(|d| d.code == crate::parser::LANG_MISSING_DELIMITER));
    }

    #[test]
    fn if_and_else_tree() {
        let r = parse(
            "component App { render { if (n == 1) { text(content: \"a\") } else { text(content: \"b\") } } }",
        );
        // The if-block IS the render root (TS behavior).
        let if_node = r.root.unwrap();
        assert_eq!(if_node.tag, "if");
        assert_eq!(
            if_node.attributes.get("condition"),
            Some(&AttrValue::Str("n == 1".into()))
        );
        assert_eq!(if_node.children.len(), 2); // then + else
        assert_eq!(if_node.children[1].tag, "else");
        assert!(r.diagnostics.is_empty());
    }

    #[test]
    fn for_directive_with_options() {
        let r = parse(
            "component App { render { for (item2 in items, virtual: \"40\") { card() } } }",
        );
        let for_node = r.root.unwrap();
        assert_eq!(for_node.tag, "for");
        assert_eq!(
            for_node.attributes.get("each"),
            Some(&AttrValue::Str("item2".into()))
        );
        assert_eq!(
            for_node.attributes.get("in"),
            Some(&AttrValue::Str("items".into()))
        );
        assert_eq!(
            for_node.attributes.get("virtual"),
            Some(&AttrValue::Str("40".into()))
        );
        assert_eq!(for_node.children[0].tag, "card");
        assert!(r.diagnostics.is_empty());
    }

    #[test]
    fn props_state_and_load() {
        let r = parse(
            "component App(title: \"hi\", count: 2) { state n = 0\r\n state list = load(\"/api/orders\") render { view {} } }",
        );
        assert_eq!(r.props[0].name, "title");
        assert_eq!(r.props[1].default_value, Some(AttrValue::Num(2.0)));
        assert_eq!(
            r.state[0].initial_value,
            AttrValue::Num(0.0)
        );
        assert_eq!(r.state[1].load.as_deref(), Some("/api/orders"));
        assert_eq!(r.state[1].initial_value, AttrValue::Str("".into()));
        assert!(r.diagnostics.is_empty());
    }

    #[test]
    fn page_shorthand_and_bare_entry() {
        let page = parse("page { view { text \"hi\" } }");
        assert_eq!(page.component_name.as_deref(), Some("Page"));
        assert!(page.root.is_some());

        let bare = parse("view { text \"hi\" }");
        assert_eq!(bare.component_name.as_deref(), Some("Page"));
        assert!(bare.root.is_some());
        assert!(bare.diagnostics.is_empty());
    }

    #[test]
    fn dotted_paths_and_member_access_glue() {
        let r = parse("component App { render { view(each: item.name) } }");
        let root = r.root.unwrap();
        assert_eq!(
            root.attributes.get("each"),
            Some(&AttrValue::Str("item.name".into()))
        );
    }

    #[test]
    fn dedupe_by_code_and_range() {
        // The same unterminated string is reported by the lexical scan once.
        let r = parse("component App { render { text(content: \"oops) } }");
        let count = r
            .diagnostics
            .iter()
            .filter(|d| d.code == crate::parser::LANG_UNTERMINATED_STRING)
            .count();
        assert_eq!(count, 1);
    }

    #[test]
    fn responsive_registry_collect_and_build() {
        // Mirrors TS collectResponsiveStyles + buildResponsiveCss byte-for-byte:
        // base decls route to the stylesheet, overrides group per breakpoint,
        // base blocks first, then canonical breakpoint order.
        let mut reg = ResponsiveRegistry::new();
        let mut first = parser::ElementNode { id: "hero".to_string(), ..Default::default() };
        first.tag = "view".to_string();
        first.styles.set("color".into(), AttrValue::Str("red".into()));
        first.styles.set("sm_padding".into(), AttrValue::Str("2rem".into()));
        let mut second = parser::ElementNode { id: "stat".to_string(), ..Default::default() };
        second.tag = "view".to_string();
        second.styles.set("lg_font_size".into(), AttrValue::Str("24px".into()));
        assert_eq!(reg.collect(&first).as_deref(), Some("hero"));
        assert_eq!(reg.collect(&second).as_deref(), Some("stat"));
        assert_eq!(
            reg.build_css(),
            "[data-nv-r=\"hero\"] { color: red }\n\
             @media (min-width: 640px) {\n[data-nv-r=\"hero\"] { padding: 2rem }\n}\n\
             @media (min-width: 1024px) {\n[data-nv-r=\"stat\"] { font-size: 24px }\n}"
        );
        // A dangerous CSS value under a responsive key sanitizes like the base
        // path (`url(javascript:...)` -> `inherit`) and still marks responsive.
        let mut bad = parser::ElementNode { tag: "view".to_string(), ..Default::default() };
        bad.styles.set("md_background".into(), AttrValue::Str("url(javascript:alert(1))".into()));
        let mut reg3 = ResponsiveRegistry::new();
        assert_eq!(reg3.collect(&bad).as_deref(), Some("node"));
        assert_eq!(
            reg3.build_css(),
            "@media (min-width: 768px) {\n[data-nv-r=\"node\"] { background: inherit }\n}"
        );
    }
}

/// The .nv parser: the element tree, attributes, directives and the
/// diagnostic (code, start, end) stream - ported 1:1 (see parser.rs).
pub mod parser;
pub use parser::{parse_tokens, AttrValue, ComponentProp, ComponentState, DiagnosticInfo, ElementNode, OrderedMap, ParseResult, NOVA_ELEMENT_CATALOG, TAG_ALIASES, POSITIONAL_CONTENT_ATTR, MAX_PARSE_DEPTH, NOVA_FOR_OPTIONS, is_void_element, unescape_nova_string, escape_nova_string};
/// Convenience: tokenize then parse (the TS `new Tokenizer(src).tokenize()`
/// + `new Parser(tokens).parse()` pair).
pub fn parse_source(source: &str) -> ParseResult {
    let tokens = Tokenizer::new(source).tokenize();
    parser::parse_tokens(&tokens)
}

/// The render engine: the static + directive (interpolation, if/for) HTML
/// emitter, ported from `@nova/web-engine` (the break-away, step 2).
pub mod render;
pub use render::{
    escape_html, evaluate_condition, interpolate, resolve_value, attr_value_to_value, is_component_tag,
    ComponentInstantiation, ComponentResolution, ComponentResolver, HtmlRenderer, RenderError,
    Scope, render_source_html, render_source_html_with, render_source_html_runtime,
    html_body_for_document,
    split_responsive_style_key, safe_responsive_selector, ResponsiveRegistry, RESPONSIVE_MEDIA,
};

/// The .nv serializer: the canonical re-print of the tree (`printNovaComponent`
/// / `printNovaElement` from `@nova/language`) behind the document-model write
/// back (the operation/undo/redo slice).
pub mod print;
pub use print::{print_nova_component, print_nova_element, MAX_SERIALIZE_DEPTH};

/// The editable document model (`ProjectDocument` from `@nova/project-model`):
/// the five visual-edit operations with the inverse-recorded undo/redo
/// history, feeding the `/__nova_api/operation|undo|redo` endpoints.
pub mod document;
pub mod motion;
pub mod fonts;
pub mod media;
pub mod metrics;
pub mod plugins;
pub use media::{list_media, upload_media};
pub mod snippets;
pub mod assets;
pub mod export;
pub use document::{OpRequest, ProjectDocument, TransactionResult};

/// The native dev server (tokio): the standalone-entry preview slice of the
/// TS `DevServer` plus the full `compileToHtml` document shell (see serve.rs).
pub mod serve;
pub use serve::{
    compose_diagnostics_page, compose_document, compose_page_html, document_render_scope,
    nova_serve, watch_entry,
    DevServerState, ReactivityInputs,
};

/// The embedded TS document runtime scripts, extracted byte-for-byte from
/// `@nova/web-engine` `src/index.ts` (see generated_runtime.rs).
pub mod generated_runtime;

/// The napi-rs bridge exports (only load-bearing for the `.node` addon).
/// Compiled only with `--features addon` (requires the msvc toolchain /
/// `libnode.dll`; the TS loader falls back to the parity CLI otherwise).
#[cfg(feature = "addon")]
pub mod load_node;

/// Token type -> the exact TS string (shared with the addon/CLI codecs).
pub fn token_type_name(tt: TokenType) -> &'static str {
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

/// The TS `Token` interface shape as a JSON string. Hand-rolled because the
/// addon's wire format is this string and per-token `serde_json::Value`
/// allocations measure slower than the TS tokenizer on some corpora - the
/// bench (bench/perf-budget.mjs) measures, we don't assume.
pub fn tokens_to_json_string(tokens: &[Token]) -> String {
    let mut out = String::with_capacity(64 * tokens.len() + 2);
    out.push('[');
    for (idx, t) in tokens.iter().enumerate() {
        if idx > 0 {
            out.push(',');
        }
        out.push_str("{\"type\":\"");
        out.push_str(token_type_name(t.token_type));
        out.push_str("\",\"value\":");
        push_json_string(&mut out, &t.value);
        out.push_str(",\"start\":");
        push_usize(&mut out, t.start);
        out.push_str(",\"end\":");
        push_usize(&mut out, t.end);
        if let Some(kind) = t.error {
            out.push_str(",\"error\":\"");
            out.push_str(kind.as_str());
            out.push('"');
        }
        out.push('}');
    }
    out.push(']');
    out
}

/// Keep the Value-shaped codec for callers/tests that want a tree.
pub fn tokens_to_json(tokens: &[Token]) -> serde_json::Value {
    let arr: Vec<serde_json::Value> = tokens
        .iter()
        .map(|t| {
            let mut obj = serde_json::json!({
                "type": token_type_name(t.token_type),
                "value": t.value,
                "start": t.start,
                "end": t.end,
            });
            if let Some(kind) = t.error {
                obj["error"] = serde_json::Value::String(kind.as_str().to_string());
            }
            obj
        })
        .collect();
    serde_json::Value::Array(arr)
}

fn push_usize(out: &mut String, mut n: usize) {
    if n == 0 {
        out.push('0');
        return;
    }
    let mut buf = [0u8; 20];
    let mut len = 0;
    while n > 0 {
        buf[len] = b'0' + (n % 10) as u8;
        n /= 10;
        len += 1;
    }
    for b in buf[..len].iter().rev() {
        out.push(*b as char);
    }
}

fn push_json_string(out: &mut String, s: &str) {
    // Fast path: no escaping needed (most identifiers / simple literals).
    if !s.bytes().any(|b| b < 0x20 || b == b'"' || b == b'\\') {
        out.push('"');
        out.push_str(s);
        out.push('"');
        return;
    }
    let escaped = serde_json::to_string(s).expect("json string");
    out.push_str(&escaped);
}

