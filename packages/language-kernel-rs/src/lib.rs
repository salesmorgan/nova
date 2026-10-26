//! The .nv tokenizer, ported 1:1 from `packages/language/src/index.ts`
//! (`class Tokenizer`). Token types, values, UTF-16 offsets and error kinds
//! must be byte-identical to the TypeScript tokenizer's output - the parity
//! suite (`tests/parity.test.ts` on the JS side, `cargo test` here) is the
//! gate for that. Zero runtime dependencies, exactly like the TS kernel.

/// Token types - the exact strings the TS `TokenType` union uses.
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

/// Slice `src` by UTF-16 code-unit offsets (matches TS `String.prototype
/// .substring`), never splitting a surrogate pair.
fn utf16_slice(src: &str, from: usize, to: usize) -> String {
    let mut out = String::with_capacity(to.saturating_sub(from));
    let mut acc = 0usize;
    for c in src.chars() {
        let units = char_units(c);
        if acc >= from && acc + units <= to {
            out.push(c);
        }
        acc += units;
        if acc >= to {
            break;
        }
    }
    out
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
                let value = utf16_slice(self.src, content_start, pos);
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
            let is_alpha_or_unicode = (code >= 97 && code <= 122)
                || (code >= 65 && code <= 90)
                || code == 95
                || is_unicode_letter(cur);
            if is_alpha_or_unicode {
                let start = pos;
                i += char_units(cur); // astral plane consumes 2 UTF-16 units
                while i < len {
                    let c = chars[i];
                    let cc = c as u32;
                    if (cc >= 97 && cc <= 122)
                        || (cc >= 65 && cc <= 90)
                        || (cc >= 48 && cc <= 57)
                        || cc == 95
                        || cc == 45
                    {
                        i += 1;
                    } else if is_unicode_letter_or_digit(c) {
                        i += char_units(c);
                    } else {
                        break;
                    }
                }
                pos = utf16_offsets[i];
                let value = utf16_slice(self.src, start, pos);
                let token_type = if KEYWORDS.contains(&value.as_str()) {
                    TokenType::Keyword
                } else {
                    TokenType::Identifier
                };
                tokens.push(Token::new(token_type, value, start, pos));
                continue;
            }

            // Numbers: digits, or a negative number (`-` + digit or `-` + `.digit`)
            let is_digit = code >= 48 && code <= 57;
            let is_negative_number = code == 45
                && i + 1 < len
                && {
                    let n = chars[i + 1] as u32;
                    (n >= 48 && n <= 57)
                        || (n == 46 && i + 2 < len && chars[i + 2] as u32 >= 48 && chars[i + 2] as u32 <= 57)
                };
            if is_digit || is_negative_number {
                let start = pos;
                if code == 45 {
                    i += 1;
                }
                let mut has_dot = false;
                while i < len {
                    let c = chars[i] as u32;
                    if c >= 48 && c <= 57 {
                        i += 1;
                    } else if c == 46 && !has_dot {
                        has_dot = true;
                        i += 1;
                    } else {
                        break;
                    }
                }
                pos = utf16_offsets[i];
                let value = utf16_slice(self.src, start, pos);
                tokens.push(Token::new(TokenType::Number, value, start, pos));
                continue;
            }

            // Unknown character -> ERROR / UNEXPECTED_TOKEN
            let start = pos;
            let value = cur.to_string();
            i += 1;
            pos = utf16_offsets[i];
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
        // Emoji are not `\p{L}` -> two UNEXPECTED_TOKEN errors (2 UTF-16
        // units each), then the string. This is the TS behavior for symbols.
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
}
