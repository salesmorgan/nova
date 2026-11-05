//! The render engine, slices 1-4 (the break-away, step 2): a `.nv` element tree
//! emits HTML5 with the exact conventions of the TypeScript renderer
//! (`@nova/web-engine` `WebCompiler.renderNode`)
//! for fully static subtrees â€” tags mapped through the element catalog,
//! sanitized attributes/URLs/CSS, the component kit (card/field/stat/badge/
//! icon/dialog), the icon set, the motion attribute, and the table depth
//! rules. Directives (`if`/`for`), custom components, interpolation
//! (`{var}` markers), component expansion (props/slots/depth guard) and
//! responsive style keys (`sm_padding` overrides) are all live; the reach
//! parity test drives the corpus the slices support.

use serde_json::Value;

use crate::parser::{AttrValue, ElementNode, NOVA_ELEMENT_CATALOG};

/// The render refused a node the slice does not support yet.
#[derive(Debug)]
pub enum RenderError {
    Dynamic(String),
}

impl std::fmt::Display for RenderError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            RenderError::Dynamic(why) => write!(f, "unsupported for the native emitter (dynamic): {}", why),
        }
    }
}

// â”€â”€ The element catalog is the kernel's ported one (single source) â”€â”€â”€â”€â”€â”€â”€â”€

fn element_spec(tag: &str) -> Option<(&'static str, bool)> {
    NOVA_ELEMENT_CATALOG
        .iter()
        .find(|(name, _, _)| *name == tag)
        .map(|(_, html, void)| (*html, *void))
}

// â”€â”€ Sanitizers (1:1 with the TypeScript renderer) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

pub fn escape_html(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for ch in s.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            c => out.push(c),
        }
    }
    out
}

pub fn sanitize_css_value(val: &str) -> String {
    let str = val.trim();
    let lower = str.to_lowercase();
    // /javascript\s*:/i | /expression\s*\(/i | url\s*\(\s*['"]?(data|javascript|vbscript):
    let blocked = has_word_colon(&lower, "javascript")
        || has_word_lparen(&lower, "expression")
        || url_scheme_blocked(&lower);
    if blocked {
        return "inherit".to_string();
    }
    let sanitized: String = str
        .chars()
        .filter(|c| !matches!(c, ';' | '"' | '\'' | '{' | '}' | '<' | '>'))
        .collect();
    escape_html(&sanitized)
}

/// Optional-space-then-char match from `at + word.len()`.
fn scan_ws_then_char(lower: &str, mut at: usize, target: char) -> bool {
    let b = lower.as_bytes();
    while at < b.len() && (b[at] == b' ' || b[at] == b'\t' || b[at] == b'\n' || b[at] == b'\r') {
        at += 1;
    }
    at < b.len() && b[at] == (target as u8)
}

fn find_word_end(hay: &str, word: &str) -> Vec<usize> {
    let mut positions = Vec::new();
    let mut from = 0usize;
    while let Some(pos) = hay[from..].find(word) {
        let at = from + pos;
        positions.push(at);
        from = at + 1;
    }
    positions
}

/// `/javascript\s*:/i` on an already-lowercased string.
fn has_word_colon(lower: &str, word: &str) -> bool {
    find_word_end(lower, word)
        .into_iter()
        .any(|at| scan_ws_then_char(lower, at + word.len(), ':'))
}

/// `/expression\s*\(/i` on an already-lowercased string.
fn has_word_lparen(lower: &str, word: &str) -> bool {
    find_word_end(lower, word)
        .into_iter()
        .any(|at| scan_ws_then_char(lower, at + word.len(), '('))
}

/// `/url\s*\(\s*['"]?(?:data|javascript|vbscript):/i` on a lowercased string.
fn url_scheme_blocked(lower: &str) -> bool {
    for at in find_word_end(lower, "url") {
        let mut i = at + 3;
        let b = lower.as_bytes();
        while i < b.len() && (b[i] as char).is_ascii_whitespace() {
            i += 1;
        }
        if i < b.len() && b[i] == b'(' {
            i += 1;
            while i < b.len() && (b[i] as char).is_ascii_whitespace() {
                i += 1;
            }
            if i < b.len() && (b[i] == b'\'' || b[i] == b'"') {
                i += 1;
            }
            for scheme in ["data:", "javascript:", "vbscript:"] {
                if lower[i..].starts_with(scheme) {
                    return true;
                }
            }
        }
    }
    false
}

pub fn sanitize_css_property_name(prop: &str) -> Option<String> {
    let mut kebab = String::with_capacity(prop.len() + 4);
    let mut prev_lower_or_digit = false;
    for ch in prop.chars() {
        if ch == '_' {
            kebab.push('-');
            continue;
        }
        if ch.is_ascii_uppercase() {
            if prev_lower_or_digit {
                kebab.push('-');
            }
            kebab.push(ch.to_ascii_lowercase());
            prev_lower_or_digit = false;
            continue;
        }
        prev_lower_or_digit = ch.is_ascii_lowercase() || ch.is_ascii_digit();
        kebab.push(ch);
    }
    let kebab = kebab.trim();
    // Strict grammar: ^[a-z][a-z0-9-]*$
    let mut chars = kebab.chars();
    match chars.next() {
        Some(first) if first.is_ascii_lowercase() => {}
        _ => return None,
    }
    for ch in chars {
        if !(ch.is_ascii_lowercase() || ch.is_ascii_digit() || ch == '-') {
            return None;
        }
    }
    Some(kebab.to_string())
}

pub fn sanitize_attribute_name(name: &str) -> Option<String> {
    let trimmed = name.trim();
    let mut chars = trimmed.chars();
    match chars.next() {
        Some(first) if first.is_ascii_alphabetic() => {}
        _ => return None,
    }
    for ch in chars {
        if !(ch.is_ascii_alphanumeric() || ch == '-') {
            return None;
        }
    }
    if trimmed.len() >= 2 && trimmed[..2].eq_ignore_ascii_case("on") {
        return None;
    }
    Some(trimmed.to_string())
}

/// `sanitizeAttributeValue` â€” the lower-cased URL attribute block.
const URL_ATTRIBUTES: &[&str] = &[
    "href", "src", "action", "formaction", "poster", "data", "background", "cite", "xlink:href", "codebase",
];

pub fn sanitize_attribute_value(name_lower: &str, val: &str) -> String {
    if name_lower.starts_with("on") {
        return String::new();
    }
    if URL_ATTRIBUTES.contains(&name_lower) {
        let normalized: String = val
            .chars()
            .filter(|c| !c.is_control() && !c.is_whitespace())
            .collect::<String>()
            .to_lowercase();
        let bad = normalized.starts_with("javascript:")
            || normalized.starts_with("vbscript:")
            || normalized.starts_with("file:")
            || (normalized.starts_with("data:")
                && (!normalized.starts_with("data:image/") || normalized.starts_with("data:image/svg")));
        if bad {
            return "#".to_string();
        }
    }
    escape_html(val)
}

/// `novaAttributeToHtmlName`: aria_/data_ prefixes underscoreâ†’hyphen.
pub fn nova_attribute_to_html_name(name: &str) -> String {
    if let Some(rest) = name.strip_prefix("aria_") {
        return format!("aria-{}", rest.replace('_', "-"));
    }
    if let Some(rest) = name.strip_prefix("data_") {
        return format!("data-{}", rest.replace('_', "-"));
    }
    name.to_string()
}

/// `splitResponsiveStyleKey` â€” `sm_padding` â†’ Some(("sm", "padding")).
pub fn split_responsive_style_key(key: &str) -> Option<(String, String)> {
    const BREAKPOINTS: &[&str] = &["xs", "sm", "md", "lg", "xl", "2xl"];
    let idx = key.find('_')?;
    if idx == 0 {
        return None;
    }
    let bp = key[..idx].to_lowercase();
    let property = &key[idx + 1..];
    if property.is_empty() || !BREAKPOINTS.contains(&bp.as_str()) {
        return None;
    }
    Some((bp, property.to_string()))
}

/// `safeResponsiveSelector`: non-[A-Za-z0-9_-] becomes `-`, empty falls to "node".
pub fn safe_responsive_selector(id: &str) -> String {
    let safe: String = id
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '_' || c == '-' {
                c
            } else {
                '-'
            }
        })
        .collect();
    if safe.is_empty() {
        "node".to_string()
    } else {
        safe
    }
}

/// The page-level responsive registry â€” the native-server counterpart of the
/// TS compile path (`beginRender` -> `collectResponsiveStyles` per node ->
/// `buildResponsiveCss` into the stylesheet). `render_node` (the
/// renderNode-direct parity surface) never holds one: like the TS renderer
/// outside `compile()`, responsive keys are simply dropped from the inline
/// `style` attribute. Insertion order is preserved (N-th node first in the
/// stylesheet), and base declarations are routed into the registry too so
/// cascade order applies cleanly.
pub struct ResponsiveRegistry {
    decls: Vec<(String, String, Vec<String>)>,
    selectors: Vec<String>,
}

/// `RESPONSIVE_MEDIA` â€” breakpoint -> CSS media query, in canonical order.
pub const RESPONSIVE_MEDIA: [(&str, &str); 6] = [
    ("xs", "(max-width: 639px)"),
    ("sm", "(min-width: 640px)"),
    ("md", "(min-width: 768px)"),
    ("lg", "(min-width: 1024px)"),
    ("xl", "(min-width: 1280px)"),
    ("2xl", "(min-width: 1536px)"),
];

impl Default for ResponsiveRegistry {
    fn default() -> Self {
        Self::new()
    }
}

impl ResponsiveRegistry {
    pub fn new() -> Self {
        Self {
            decls: Vec::new(),
            selectors: Vec::new(),
        }
    }

    /// `collectResponsiveStyles(node)`: returns the `data-nv-r` selector when
    /// `node` carries at least one responsive override, else `None`. Invalid
    /// properties/values are skipped identically to the TS compiler.
    pub fn collect(&mut self, node: &ElementNode) -> Option<String> {
        let mut base: Vec<String> = Vec::new();
        let mut overrides: Vec<(String, Vec<String>)> = Vec::new();
        let mut has_responsive = false;
        for (k, v) in node.styles.iter() {
            let resp = split_responsive_style_key(k);
            let owned_prop = match &resp {
                Some((_, property)) => property.clone(),
                None => k.to_string(),
            };
            let safe_prop = match sanitize_css_property_name(&owned_prop) {
                Some(p) => p,
                None => continue,
            };
            let safe_val = sanitize_css_value(&attr_value_string(v));
            if safe_val.is_empty() {
                continue;
            }
            match resp {
                Some((bp, _)) => {
                    has_responsive = true;
                    match overrides.iter_mut().find(|(b, _)| *b == bp) {
                        Some((_, arr)) => arr.push(format!("{}: {}", safe_prop, safe_val)),
                        None => overrides.push((bp, vec![format!("{}: {}", safe_prop, safe_val)])),
                    }
                }
                None => base.push(format!("{}: {}", safe_prop, safe_val)),
            }
        }
        if !has_responsive {
            return None;
        }
        let selector = safe_responsive_selector(&node.id);
        if !self.selectors.contains(&selector) {
            self.selectors.push(selector.clone());
        }
        if !base.is_empty() {
            match self
                .decls
                .iter_mut()
                .find(|(s, b, _)| *s == selector && b == "base")
            {
                Some((_, _, arr)) => {
                    let base = base.clone();
                    arr.extend(base);
                }
                None => self.decls.push((selector.clone(), "base".to_string(), base)),
            }
        }
        for (bp, decls) in overrides {
            match self
                .decls
                .iter_mut()
                .find(|(s, b, _)| *s == selector && *b == bp)
            {
                Some((_, _, arr)) => arr.extend(decls),
                None => self.decls.push((selector.clone(), bp, decls)),
            }
        }
        Some(selector)
    }

    /// `buildResponsiveCss()`: base blocks first, then per-breakpoint
    /// `@media` blocks in canonical breakpoint order (blocks keep the node
    /// collection order inside each group). Empty when nothing collected.
    pub fn build_css(&self) -> String {
        if self.decls.is_empty() {
            return String::new();
        }
        let mut base_blocks: Vec<String> = Vec::new();
        let mut by_bp: Vec<(&str, Vec<String>)> = Vec::new();
        for (selector, bp, list) in &self.decls {
            let block = format!("[data-nv-r=\"{}\"] {{ {} }}", selector, list.join("; "));
            if bp == "base" {
                base_blocks.push(block);
                continue;
            }
            match by_bp.iter_mut().find(|(b, _)| b == bp) {
                Some((_, arr)) => arr.push(block),
                None => by_bp.push((bp.as_str(), vec![block])),
            }
        }
        let mut parts: Vec<String> = Vec::new();
        if !base_blocks.is_empty() {
            parts.push(base_blocks.join("\n"));
        }
        for (bp, mq) in RESPONSIVE_MEDIA.iter() {
            if let Some((_, blocks)) = by_bp.iter().find(|(b, _)| *b == *bp) {
                parts.push(format!("@media {} {{\n{}\n}}", mq, blocks.join("\n")));
            }
        }
        parts.join("\n")
    }
}

// â”€â”€ Motion (1:1 with @nova/motion) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

pub const MOTION_ATTR: &str = "data-nv-anim";

const CSS_ANIMATION_KEYWORDS: &[&str] = &[
    "ease", "linear", "ease-in", "ease-out", "ease-in-out", "step-start", "step-end", "infinite",
    "normal", "reverse", "alternate", "alternate-reverse", "forwards", "backwards", "both", "none",
    "running", "paused",
];

pub fn parse_animation_names(value: &str) -> Vec<String> {
    if value.is_empty() {
        return Vec::new();
    }
    value
        .split(|c: char| c == ',' || c.is_whitespace())
        .map(|s| s.trim())
        .filter(|s| {
            if s.is_empty() {
                return false;
            }
            // CSS_IDENT_RE: /^[A-Za-z_][A-Za-z0-9_-]*$/
            let mut ch = s.chars();
            match ch.next() {
                Some(f) if f.is_ascii_alphabetic() || f == '_' => {}
                _ => return false,
            }
            for c in ch {
                if !(c.is_ascii_alphanumeric() || c == '_' || c == '-') {
                    return false;
                }
            }
            !CSS_ANIMATION_KEYWORDS.contains(&s.to_lowercase().as_str())
        })
        .map(String::from)
        .collect()
}

// â”€â”€ The component kit + the icon set (1:1 with icons.ts) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

const NOVA_COMPONENT_TAGS: &[&str] = &["card", "field", "stat", "badge", "icon", "dialog"];
const NOVA_BADGE_TONES: &[&str] = &["success", "warning", "danger", "info", "neutral"];
const NOVA_DELTA_TONES: &[&str] = &["up", "down"];

pub struct NovaIcon {
    pub name: &'static str,
    pub path: Option<&'static str>,
    pub path2: Option<&'static str>,
    pub path3: Option<&'static str>,
    pub circle: Option<(f64, f64, f64)>, // cx, cy, r
    pub line: Option<(f64, f64, f64, f64)>,
    pub line2: Option<(f64, f64, f64, f64)>,
    pub line3: Option<(f64, f64, f64, f64)>,
}

const NOVA_ICONS: &[NovaIcon] = &[
    NovaIcon { name: "check", path: Some("M4 12.5 L9 17.5 L20 6.5"), path2: None, path3: None, circle: None, line: None, line2: None, line3: None },
    NovaIcon { name: "plus", path: Some("M12 5 L12 19"), path2: None, path3: None, circle: None, line: Some((5.0, 12.0, 19.0, 12.0)), line2: None, line3: None },
    NovaIcon { name: "close", path: Some("M6 6 L18 18"), path2: None, path3: None, circle: None, line: Some((18.0, 6.0, 6.0, 18.0)), line2: None, line3: None },
    NovaIcon { name: "menu", path: Some("M4 7 L20 7"), path2: None, path3: None, circle: None, line: Some((4.0, 12.0, 20.0, 12.0)), line2: Some((4.0, 17.0, 20.0, 17.0)), line3: None },
    NovaIcon { name: "search", path: None, path2: None, path3: None, circle: Some((11.0, 11.0, 6.0)), line: Some((15.5, 15.5, 20.0, 20.0)), line2: None, line3: None },
    NovaIcon { name: "home", path: Some("M4 11 L12 4 L20 11"), path2: Some("M6.5 9.5 L6.5 20 L17.5 20 L17.5 9.5"), path3: None, circle: None, line: None, line2: None, line3: None },
    NovaIcon { name: "user", path: Some("M5 20 C5 16, 19 16, 19 20"), path2: None, path3: None, circle: Some((12.0, 8.0, 3.5)), line: None, line2: None, line3: None },
    NovaIcon { name: "star", path: Some("M12 4 L14.6 9.3 L20.3 10 L16.2 14 L17.3 19.7 L12 17 L6.7 19.7 L7.8 14 L3.7 10 L9.4 9.3 Z"), path2: None, path3: None, circle: None, line: None, line2: None, line3: None },
    NovaIcon { name: "heart", path: Some("M12 20 C4 14.5, 4 8.5, 7.5 6.5 C10 5.2, 12 7, 12 9 C12 7, 14 5.2, 16.5 6.5 C20 8.5, 20 14.5, 12 20 Z"), path2: None, path3: None, circle: None, line: None, line2: None, line3: None },
    NovaIcon { name: "bell", path: Some("M6 17 C7.5 15, 7.5 12, 7.5 9.5 C7.5 6.7, 9.5 4.5, 12 4.5 C14.5 4.5, 16.5 6.7, 16.5 9.5 C16.5 12, 16.5 15, 18 17 Z"), path2: None, path3: None, circle: None, line: Some((10.0, 19.5, 14.0, 19.5)), line2: None, line3: None },
    NovaIcon { name: "calendar", path: Some("M4 8 L20 8 L20 20 L4 20 Z"), path2: None, path3: None, circle: None, line: Some((8.0, 4.0, 8.0, 8.0)), line2: Some((16.0, 4.0, 16.0, 8.0)), line3: Some((4.0, 12.0, 20.0, 12.0)) },
    NovaIcon { name: "clock", path: Some("M12 8 L12 12 L15 14"), path2: None, path3: None, circle: Some((12.0, 12.0, 8.0)), line: None, line2: None, line3: None },
    NovaIcon { name: "trash", path: Some("M5 7 L19 7"), path2: Some("M7 7 L7 20 L17 20 L17 7"), path3: None, circle: None, line: Some((10.0, 4.0, 14.0, 4.0)), line2: None, line3: None },
    NovaIcon { name: "download", path: Some("M12 4 L12 15"), path2: Some("M7 11 L12 16 L17 11"), path3: Some("M5 20 L19 20"), circle: None, line: None, line2: None, line3: None },
    NovaIcon { name: "upload", path: Some("M12 16 L12 5"), path2: Some("M7 9 L12 4 L17 9"), path3: Some("M5 20 L19 20"), circle: None, line: None, line2: None, line3: None },
    NovaIcon { name: "eye", path: Some("M2.5 12 C5 8, 19 8, 21.5 12 C19 16, 5 16, 2.5 12 Z"), path2: None, path3: None, circle: Some((12.0, 12.0, 2.5)), line: None, line2: None, line3: None },
    NovaIcon { name: "lock", path: Some("M6 11 L18 11 L18 20 L6 20 Z"), path2: Some("M8.5 11 L8.5 8 C8.5 5.8, 15.5 5.8, 15.5 8 L15.5 11"), path3: None, circle: None, line: None, line2: None, line3: None },
    NovaIcon { name: "mail", path: Some("M3 6 L21 6 L21 18 L3 18 Z"), path2: Some("M3 7 L12 13.5 L21 7"), path3: None, circle: None, line: None, line2: None, line3: None },
    NovaIcon { name: "folder", path: Some("M3 6 L10 6 L12 9 L21 9 L21 19 L3 19 Z"), path2: None, path3: None, circle: None, line: None, line2: None, line3: None },
    NovaIcon { name: "file", path: Some("M6 3 L14 3 L18 7 L18 21 L6 21 Z"), path2: Some("M14 3 L14 7 L18 7"), path3: None, circle: None, line: None, line2: None, line3: None },
    NovaIcon { name: "chevron-down", path: Some("M6 9.5 L12 15.5 L18 9.5"), path2: None, path3: None, circle: None, line: None, line2: None, line3: None },
    NovaIcon { name: "chevron-right", path: Some("M9.5 6 L15.5 12 L9.5 18"), path2: None, path3: None, circle: None, line: None, line2: None, line3: None },
    NovaIcon { name: "external", path: Some("M14 4 L20 4 L20 10"), path2: Some("M20 4 L11 13"), path3: Some("M18 14 L18 20 L4 20 L4 6 L10 6"), circle: None, line: None, line2: None, line3: None },
    NovaIcon { name: "info", path: Some("M12 11 L12 16.5"), path2: None, path3: None, circle: Some((12.0, 12.0, 8.0)), line: Some((12.0, 7.5, 12.0, 8.2)), line2: None, line3: None },
    NovaIcon { name: "warning", path: Some("M12 4 L21 20 L3 20 Z"), path2: Some("M12 10 L12 14.5"), path3: None, circle: None, line: Some((12.0, 17.0, 12.0, 17.7)), line2: None, line3: None },
];

fn find_nova_icon(name: &str) -> Option<&'static NovaIcon> {
    let key = name.trim().to_lowercase();
    NOVA_ICONS.iter().find(|i| key == i.name)
}

fn num_str(n: f64) -> String {
    if n.fract() == 0.0 && n.abs() < 1e15 {
        format!("{}", n as i64)
    } else {
        format!("{}", n)
    }
}

/// The TS ident check `^[A-Za-z_][A-Za-z0-9_]*$` (for `model`/`bind` values
/// and table controllers â€” not the attr-name sanitizer, which is stricter).
fn is_plain_ident(s: &str) -> bool {
    if s.is_empty() {
        return false;
    }
    let first = s.chars().next().unwrap();
    if !(first.is_ascii_alphabetic() || first == '_') {
        return false;
    }
    s.chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '_')
}

/// Same check, typed to Option<String> for the `if let` sites.
fn is_plain_ident_typed(s: &str) -> Option<String> {
    if is_plain_ident(s) {
        Some(s.to_string())
    } else {
        None
    }
}

fn attr_value_string(v: &AttrValue) -> String {
    match v {
        AttrValue::Str(s) => s.clone(),
        AttrValue::Bool(b) => b.to_string(),
        AttrValue::Num(n) => num_str(*n),
    }
}

// â”€â”€ The scope + the expression evaluator (`resolveValue`, `evaluateCondition`,
//    `interpolateWith` â€” ported 1:1; the scope carries JS-JSON values) â”€â”€â”€â”€â”€

pub type Scope = Vec<(String, Value)>;

// â”€â”€ Component expansion (slice 3) â€” the resolver API mirrors the TS
//    `ComponentResolver` + `ComponentResolution` shapes. â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

#[derive(Clone, Copy)]
pub struct ComponentInstantiation<'a> {
    pub attributes: &'a crate::parser::OrderedMap,
    pub children: &'a [ElementNode],
}

/// What a resolver returns: the component tree, optional default props and
/// optional named slots. `None`-equivalent means "no such component".
pub struct ComponentResolution {
    pub root: ElementNode,
    pub props: Option<Scope>,
    pub slots: Option<Vec<(String, Vec<ElementNode>)>>,
}

pub type ComponentResolver = Box<dyn Fn(&str, &ComponentInstantiation) -> Option<ComponentResolution>>;

/// The TS `/^[A-Z][a-zA-Z0-9_]*$/` custom-component tag test.
pub fn is_component_tag(tag: &str) -> bool {
    let mut chars = tag.chars();
    match chars.next() {
        Some(c) if c.is_ascii_uppercase() => {}
        _ => return false,
    }
    chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
}

/// Insert into a `Record`-shaped scope: object-spread semantics â€” the value
/// wins, the first-insertion position stays.
pub(crate) fn scope_insert_or_replace(target: &mut Vec<(String, Value)>, key: &str, value: Value) {
    if let Some(slot) = target.iter_mut().find(|(k, _)| k == key) {
        slot.1 = value;
    } else {
        target.push((key.to_string(), value));
    }
}

/// `{...stores, ...props, ...state}`: the state blob wins on collision but a
/// colliding key keeps its first-insertion position.
fn merged_scope(state: &Scope, props: &Scope) -> Scope {
    let mut out = props.clone();
    for (k, v) in state.iter() {
        scope_insert_or_replace(&mut out, k, v.clone());
    }
    out
}

/// `{...componentProps, ...instanceProps, ...node.attributes}` â€” the same
/// object-spread semantics over the three layers.
fn merged_props(
    component_props: &Scope,
    instance_props: Option<&Scope>,
    instantiation_attrs: &crate::parser::OrderedMap,
) -> Scope {
    let mut out = component_props.clone();
    if let Some(ip) = instance_props {
        for (k, v) in ip.iter() {
            scope_insert_or_replace(&mut out, k, v.clone());
        }
    }
    for (k, v) in instantiation_attrs.iter() {
        scope_insert_or_replace(&mut out, k, attr_value_to_value(v));
    }
    out
}

/// An `.nv` attribute value as the JS scope value it would become.
pub fn attr_value_to_value(v: &AttrValue) -> Value {
    match v {
        AttrValue::Str(s) => Value::String(s.clone()),
        AttrValue::Bool(b) => Value::Bool(*b),
        AttrValue::Num(n) => serde_json::Number::from_f64(*n)
            .map(Value::Number)
            .unwrap_or(Value::Null),
    }
}

/// Replace every `data-nova-slot` outlet in a resolved tree with the
/// instantiation's slot content (`fillSlots`).
fn fill_slots(
    node: &ElementNode,
    slots: &[(String, Vec<ElementNode>)],
) -> ElementNode {
    let marker = node
        .attributes
        .get("data-nova-slot")
        .or_else(|| node.attributes.get("data_nova_slot"));
    if let Some(AttrValue::Str(name)) = marker {
        let outlet = slots.iter().find(|(k, _)| k == name);
        let mut rest = node.attributes.clone();
        rest.remove("data-nova-slot");
        rest.remove("data_nova_slot");
        return ElementNode {
            id: node.id.clone(),
            tag: node.tag.clone(),
            attributes: rest,
            styles: node.styles.clone(),
            children: outlet.map(|(_, content)| content.clone()).unwrap_or_default(),
        };
    }
    ElementNode {
        id: node.id.clone(),
        tag: node.tag.clone(),
        attributes: node.attributes.clone(),
        styles: node.styles.clone(),
        children: node
            .children
            .iter()
            .map(|child| fill_slots(child, slots))
            .collect(),
    }
}


// â”€â”€ `evaluateCondition` (the tokenizer + the recursive descent, ported 1:1) â”€

#[derive(Debug, Clone, PartialEq)]
enum CondToken {
    Op(String),
    Paren(char),
    Operand(String),
}

fn tokenize_condition(expr: &str) -> Vec<CondToken> {
    let chars: Vec<char> = expr.chars().collect();
    let mut tokens = Vec::new();
    let n = chars.len();
    let two_char_ops = ["===", "!==", "==", "!=", ">=", "<=", "&&", "||"];
    let mut i = 0usize;
    while i < n {
        let c = chars[i];
        if c == ' ' || c == '\t' || c == '\n' || c == '\r' {
            i += 1;
            continue;
        }
        if c == '(' || c == ')' {
            tokens.push(CondToken::Paren(c));
            i += 1;
            continue;
        }
        let mut matched_op: Option<&str> = None;
        for op in two_char_ops {
            // expr.startsWith(op, i)
            if i + op.chars().count() <= n
                && chars[i..i + op.chars().count()].iter().collect::<String>() == *op
            {
                matched_op = Some(op);
                break;
            }
        }
        if let Some(op) = matched_op {
            tokens.push(CondToken::Op(op.to_string()));
            i += op.chars().count();
            continue;
        }
        if c == '!' || c == '>' || c == '<' {
            tokens.push(CondToken::Op(c.to_string()));
            i += 1;
            continue;
        }
        // A lone `=` (the kernel tokenizer splits `===` into `==` + `=`)
        // becomes an op token the parser ignores: without this the bare
        // operand scan below never advances and the renderer hangs.
        if c == '=' {
            tokens.push(CondToken::Op("=".to_string()));
            i += 1;
            continue;
        }
        if c == '"' || c == '\'' {
            let quote = c;
        // Bare operand (property path, number, true/false/null, identifier).
        let start = i;
            i += 1;
            while i < n {
                if chars[i] == '\\' {
                    i += 2;
                    continue;
                }
                if chars[i] == quote {
                    i += 1;
                    break;
                }
                i += 1;
            }
            tokens.push(CondToken::Operand(chars[start..i].iter().collect()));
            continue;
        }
        let start = i;
        while i < n
            && !matches!(
                chars[i],
                '(' | ')' | '!' | '<' | '>' | '=' | '&' | '|' | ' ' | '\t' | '\n' | '\r'
            )
        {
            i += 1;
        }
        tokens.push(CondToken::Operand(chars[start..i].iter().collect()));
    }
    tokens
}

struct CondParser<'a> {
    tokens: &'a [CondToken],
    pos: usize,
}

impl<'a> CondParser<'a> {
    fn peek(&self) -> Option<&CondToken> {
        self.tokens.get(self.pos)
    }
    fn next(&mut self) -> Option<&CondToken> {
        self.pos += 1;
        self.tokens.get(self.pos - 1)
    }
    fn parse_or(&mut self, scope: &Scope) -> bool {
        let mut left = self.parse_and(scope);
        while let Some(CondToken::Op(op)) = self.peek() {
            if op != "||" {
                break;
            }
            self.next();
            let right = self.parse_and(scope);
            left = left || right;
        }
        left
    }
    fn parse_and(&mut self, scope: &Scope) -> bool {
        let mut left = self.parse_unary(scope);
        while let Some(CondToken::Op(op)) = self.peek() {
            if op != "&&" {
                break;
            }
            self.next();
            let right = self.parse_unary(scope);
            left = left && right;
        }
        left
    }
    fn parse_unary(&mut self, scope: &Scope) -> bool {
        if let Some(CondToken::Op(op)) = self.peek() {
            if op == "!" {
                self.next();
                return !self.parse_unary(scope);
            }
        }
        self.parse_primary(scope)
    }
    fn parse_primary(&mut self, scope: &Scope) -> bool {
        let Some(t) = self.peek().cloned() else {
            return false;
        };
        if let CondToken::Paren('(') = t {
            self.next();
            let value = self.parse_or(scope);
            if let Some(CondToken::Paren(')')) = self.peek() {
                self.next();
            }
            return value;
        }
        if let CondToken::Operand(value) = t {
            self.next();
            if let Some(CondToken::Op(op)) = self.peek() {
                let compare = matches!(
                    op.as_str(),
                    "===" | "==" | "!==" | "!=" | ">=" | "<=" | ">" | "<"
                );
                if compare {
                    let op = op.clone();
                    self.next();
                    let rhs_tok = self.next().cloned();
                    let rhs = match rhs_tok {
                        Some(CondToken::Operand(v)) => v,
                        _ => String::new(),
                    };
                    let left_val = resolve_value(&value, scope);
                    let right_val = resolve_value(&rhs, scope);
                    let strict = op == "===" || op == "!==";
                    return match op.as_str() {
                        "==" | "===" | "!=" | "!==" => {
                            let eq = match (left_val, right_val) {
                                (Some(l), Some(r)) => {
                                    if strict {
                                        js_strict_eq(&l, &r)
                                    } else {
                                        js_loose_eq(&l, &r)
                                    }
                                }
                                (None, None) => strict,
                                (None, Some(Value::Null)) | (Some(Value::Null), None) => !strict,
                                _ => false,
                            };
                            op.starts_with('!') != eq
                        }
                        ">" => js_to_num(left_val.as_ref().unwrap_or(&Value::Null)) > js_to_num(right_val.as_ref().unwrap_or(&Value::Null)),
                        ">=" => js_to_num(left_val.as_ref().unwrap_or(&Value::Null)) >= js_to_num(right_val.as_ref().unwrap_or(&Value::Null)),
                        "<" => js_to_num(left_val.as_ref().unwrap_or(&Value::Null)) < js_to_num(right_val.as_ref().unwrap_or(&Value::Null)),
                        "<=" => js_to_num(left_val.as_ref().unwrap_or(&Value::Null)) <= js_to_num(right_val.as_ref().unwrap_or(&Value::Null)),
                        _ => false,
                    };
                }
            }
            return resolve_value(&value, scope).map(|v| js_truthy(&v)).unwrap_or(false);
        }
        // Unexpected token: consume and treat as false to keep parsing.
        self.next();
        false
    }
}

/// `evaluateCondition` â€” the documented grammar; empty -> false.
pub fn evaluate_condition(expr: &str, scope: &Scope) -> bool {
    let trimmed = expr.trim();
    if trimmed.is_empty() {
        return false;
    }
    let tokens = tokenize_condition(trimmed);
    let mut parser = CondParser {
        tokens: &tokens,
        pos: 0,
    };
    parser.parse_or(scope)
}

fn scope_get<'a>(scope: &'a Scope, name: &str) -> Option<&'a Value> {
    scope.iter().find(|(k, _)| k == name).map(|(_, v)| v)
}

/// JS `Number(str)` for the literals the lexer/corpus produces (no hex / no
/// trailing-dot / no leading-plus-with-space weirdness accepted).
fn js_number(s: &str) -> f64 {
    let t = s.trim();
    if t.is_empty() {
        return 0.0; // Number("") -> 0
    }
    match t.parse::<f64>() {
        Ok(n) if n.is_finite() || t.eq_ignore_ascii_case("infinity") => n,
        _ => f64::NAN,
    }
}

/// JS `Number(value)` over the scope value space.
fn js_to_num(v: &Value) -> f64 {
    match v {
        Value::Null => 0.0,
        Value::Bool(b) => {
            if *b {
                1.0
            } else {
                0.0
            }
        }
        Value::Number(n) => n.as_f64().unwrap_or(f64::NAN),
        Value::String(s) => js_number(s),
        Value::Array(_) | Value::Object(_) => f64::NAN,
    }
}

/// JS truthiness over the scope value space (objects are truthy).
fn js_truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => {
            let f = n.as_f64().unwrap_or(f64::NAN);
            f != 0.0 && !f.is_nan()
        }
        Value::String(s) => !s.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

/// The TS `String(value)` for interpolation output.
pub fn js_string(v: &Value) -> String {
    match v {
        Value::Null => "null".to_string(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => {
            let f = n.as_f64().unwrap_or(f64::NAN);
            if f.is_nan() {
                "NaN".to_string()
            } else if f.is_infinite() {
                if f > 0.0 { "Infinity".to_string() } else { "-Infinity".to_string() }
            } else {
                num_str(f)
            }
        }
        Value::String(s) => s.clone(),
        Value::Array(arr) => arr
            .iter()
            .map(|x| match x {
                Value::Null => "null".to_string(),
                Value::String(s) => s.clone(),
                Value::Object(_) => "[object Object]".to_string(),
                other => js_string(other),
            })
            .collect::<Vec<_>>()
            .join(","),
        Value::Object(_) => "[object Object]".to_string(),
    }
}

/// Loose JS equality (`==` / `===` share this for the corpus value space).
fn js_loose_eq(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Null, Value::Null) => true,
        (Value::Null, _) | (_, Value::Null) => false,
        (Value::Bool(x), Value::Bool(y)) => x == y,
        (Value::Number(x), Value::Number(y)) => x.as_f64() == y.as_f64(),
        (Value::String(x), Value::String(y)) => x == y,
        (Value::Bool(_), _) | (_, Value::Bool(_)) => js_to_num(a) == js_to_num(b),
        (Value::Number(_), Value::String(_)) | (Value::String(_), Value::Number(_)) => js_to_num(a) == js_to_num(b),
        (Value::Object(_), _) | (_, Value::Object(_)) => false, // reference equality: never equal except to themselves
        (Value::Array(_), _) | (_, Value::Array(_)) => false,
    }
}

/// JS `===` over the scope value space (types must agree; `None` = undefined).
fn js_strict_eq(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Null, Value::Null) => true,
        (Value::Bool(x), Value::Bool(y)) => x == y,
        (Value::Number(x), Value::Number(y)) => x.as_f64() == y.as_f64(),
        (Value::String(x), Value::String(y)) => x == y,
        _ => false,
    }
}

/// `resolveValue`: literals, dotted paths (with `length` on arrays/strings)
/// and a plain scope lookup.
pub fn resolve_value(token: &str, scope: &Scope) -> Option<Value> {
    let trimmed = token.trim();
    if trimmed == "true" {
        return Some(Value::Bool(true));
    }
    if trimmed == "false" {
        return Some(Value::Bool(false));
    }
    if trimmed == "null" {
        return Some(Value::Null);
    }
    if trimmed == "undefined" {
        return None;
    }
    if (trimmed.starts_with('"') && trimmed.ends_with('"') && trimmed.len() >= 2)
        || (trimmed.starts_with('\'') && trimmed.ends_with('\'') && trimmed.len() >= 2)
    {
        return Some(Value::String(crate::parser::unescape_nova_string(&trimmed[1..trimmed.len() - 1])));
    }
    let num = js_number(trimmed);
    if !trimmed.is_empty() && !num.is_nan() {
        return Some(Value::from(num));
    }

    if trimmed.contains('.') {
        let mut curr: Option<Value> = Some(Value::Object(
            scope.iter().map(|(k, v)| (k.clone(), v.clone())).collect(),
        ));
        for part in trimmed.split('.') {
            match curr {
                None => return None,
                Some(Value::Object(map)) => {
                    curr = map.get(part).cloned();
                }
                Some(Value::Array(arr)) => {
                    if part == "length" {
                        curr = Some(Value::from(arr.len() as f64));
                    } else {
                        curr = part
                            .parse::<usize>()
                            .ok()
                            .and_then(|i| arr.get(i).cloned());
                    }
                }
                Some(Value::String(_)) => return None, // TS: `typeof curr !== "object"` rejects strings entirely
                Some(_) => return None,
            }
        }
        return curr;
    }

    scope_get(scope, trimmed).cloned()
}

/// `interpolateWith` â€” replace every `{var}` whose lookup resolves.
pub fn interpolate(text: &str, scope: &Scope) -> String {
    let mut result = String::from(text);
    for name in interpolation_names(text) {
        if let Some(value) = resolve_value(&name, scope) {
            let needle = format!("{{{}}}", name);
            result = result.replace(&needle, &js_string(&value));
        }
    }
    result
}

/// The `INTERPOLATION_RE` = /\{([a-zA-Z0-9_.]+)\}/g matches, in source order.
pub fn interpolation_names(text: &str) -> Vec<String> {
    let bytes = text.as_bytes();
    let mut names = Vec::new();
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'{' {
            let mut j = i + 1;
            while j < bytes.len()
                && (bytes[j].is_ascii_alphanumeric() || bytes[j] == b'.' || bytes[j] == b'_')
            {
                j += 1;
            }
            if j < bytes.len() && bytes[j] == b'}' && j > i + 1 {
                names.push(text[i + 1..j].to_string());
                i = j + 1;
                continue;
            }
        }
        i += 1;
    }
    names
}

// â”€â”€ The emitter (slices 1-3: static subtrees + directives + components) â”€â”€

#[derive(Default)]
pub struct HtmlRenderer {
    table_depth: u32,
    /// The custom-component resolver (`WebCompiler`'s `componentResolver`).
    resolver: Option<ComponentResolver>,
    /// The studio-bridge id mode (`compileToHtml`'s `enableStudioBridge`):
    /// bridges carry `data-nova-id` attributes for the overlay/inspector.
    bridge: bool,
    /// Document-mode page stylesheet (`compileToHtml`'s always-active
    /// `activeResponsiveDecls`): when set, responsive overrides route into the
    /// registry and responsive nodes switch to the `data-nv-r` attribute.
    page_registry: Option<ResponsiveRegistry>,
}


impl HtmlRenderer {
    pub fn new() -> Self {
        Self::default()
    }

    /// `WebCompiler.renderNode` for the static + directive + component subset.
    /// `state` is the page scope the TS renderer receives as `componentState`
    /// (the harness merges stores+props+state); `props` is the expansion's
    /// prop overlay (`componentProps`), resolved per-node as
    /// `{...stores, ...props, ...state}` with object-spread collision rules.
    pub fn render_node(
        &mut self,
        node: &ElementNode,
        state: &Scope,
        props: &Scope,
        table_row_loop: bool,
        expansion_depth: usize,
    ) -> Result<String, RenderError> {
        if node.tag == "if" {
            return self.render_if(node, state, props, expansion_depth);
        }
        if node.tag == "for" {
            return self.render_for(node, state, props, table_row_loop, expansion_depth);
        }
        // Custom components (PascalCase): expand via the resolver when it has
        // the tag (prop defaults + slots honored), otherwise the wrapper div.
        if is_component_tag(&node.tag) {
            if expansion_depth >= 32 {
                return Ok(format!(
                    "<!-- Max component expansion depth reached for <{}> -->",
                    escape_html(&node.tag)
                ));
            }
            if let Some(resolution) = self
                .resolver
                .as_ref()
                .and_then(|resolver| {
                    resolver(
                        &node.tag,
                        &ComponentInstantiation {
                            attributes: &node.attributes,
                            children: &node.children,
                        },
                    )
                })
            {
                let slots = match resolution.slots {
                    Some(named) => named,
                    None => vec![("default".to_string(), node.children.clone())],
                };
                let root = fill_slots(&resolution.root, &slots);
                let new_props = merged_props(props, resolution.props.as_ref(), &node.attributes);
                return self.render_node(&root, state, &new_props, false, expansion_depth + 1);
            }
            let mut inner = String::new();
            for child in &node.children {
                inner.push_str(&self.render_node(child, state, props, false, expansion_depth)?);
            }
            let comp_attr = if self.bridge && !node.id.is_empty() {
                format!(" data-nova-id=\"{}\"", escape_html(&node.id))
            } else {
                String::new()
            };
            return Ok(format!(
                "<div data-nova-component=\"{}\"{}>{}</div>",
                escape_html(&node.tag),
                comp_attr,
                inner
            ));
        }
        if node.tag == "model" || node.tag == "scene3d" {
            return Err(RenderError::Dynamic(format!("<{}> scene", node.tag)));
        }
        // `{...stores, ...props, ...state}` â€” the per-node memoized merge the
        // TS renderer computes for the attribute/content interpolation.
        let scope = merged_scope(state, props);

        let heading_level = if node.tag == "heading" {
            node.attributes
                .get("level")
                .map(attr_value_string)
                .filter(|s| s.chars().any(|c| ('1'..='6').contains(&c)))
                .map(|s| format!("h{}", s))
        } else {
            None
        };
        let (element_html_tag, is_void) = match element_spec(&node.tag) {
            Some((html, void)) => {
                if node.tag == "header" && self.table_depth > 0 {
                    ("th".to_string(), false)
                } else {
                    match heading_level {
                        Some(h) => (h, void),
                        None => (html.to_string(), void),
                    }
                }
            }
            None => ("div".to_string(), false),
        };
        let is_script_tag = node.tag == "script";

        let mut attrs: Vec<String> = Vec::new();
        let mut binding_parts: Vec<String> = Vec::new();
        let mut table_controller = false;
        if self.bridge && !node.id.is_empty() {
            attrs.push(format!("data-nova-id=\"{}\"", escape_html(&node.id)));
        }
        if node.tag == "row" {
            attrs.push("data-nova-row".to_string());
        } else if node.tag == "cell" {
            attrs.push("data-nova-cell".to_string());
        } else if node.tag == "header" && self.table_depth > 0 {
            attrs.push("data-nova-header-cell".to_string());
        }

        for (k, v) in node.attributes.iter() {
            if k == "content" || k == "label" {
                continue;
            }
            if k == "level" && node.tag == "heading" {
                continue;
            }
            let v_str = attr_value_string(v);
            if node.tag == "model" {
                let key = k.to_lowercase();
                match key.as_str() {
                    "src" | "alt" | "background" => {
                        if !v_str.trim().is_empty() {
                            return Err(RenderError::Dynamic("<model> rendering".to_string()));
                        }
                        continue;
                    }
                    "camera" | "fov" | "controls" | "autorotate" | "spin" => {
                        return Err(RenderError::Dynamic("<model> viewer controls".to_string()));
                    }
                    _ => {}
                }
            }
            if k.eq_ignore_ascii_case("style") {
                continue;
            }
            if node.tag == "table"
                && ["sort", "order", "filter", "page", "pagesize"]
                    .contains(&k.to_lowercase().as_str())
            {
                let key = v_str.trim();
                if is_plain_ident(key) {
                    table_controller = true;
                    let marker = if k.to_lowercase() == "pagesize" { "page-size" } else { &k.to_lowercase()[..] };
                    attrs.push(format!(
                        "data-nova-table-{}=\"{}\"",
                        marker,
                        escape_html(key)
                    ));
                }
                continue;
            }
            if k.eq_ignore_ascii_case("onclick") {
                let action = v_str.trim();
                if !action.is_empty() && !action.to_lowercase().starts_with("javascript:") {
                    attrs.push(format!("data-nova-action=\"{}\"", escape_html(action)));
                }
                continue;
            }
            if k.eq_ignore_ascii_case("onsubmit") {
                let action = v_str.trim();
                if !action.is_empty() && !action.to_lowercase().starts_with("javascript:") {
                    attrs.push(format!("data-nova-submit=\"{}\"", escape_html(action)));
                }
                continue;
            }
            if k.eq_ignore_ascii_case("model") || k.eq_ignore_ascii_case("bind") {
                let key = v_str.trim();
                if let Some(ident) = is_plain_ident_typed(key) {
                    attrs.push(format!("data-nova-model=\"{}\"", escape_html(&ident)));
                }
                continue;
            }
            if node.tag == "form"
                && (k.eq_ignore_ascii_case("validate") || k.eq_ignore_ascii_case("optimistic"))
            {
                let key = v_str.trim();
                if let Some(ident) = is_plain_ident_typed(key) {
                    if k.eq_ignore_ascii_case("validate") {
                        attrs.push(format!("data-nova-validate=\"{}\"", escape_html(&ident)));
                        attrs.push("novalidate".to_string());
                    } else {
                        attrs.push(format!("data-nova-optimistic=\"{}\"", escape_html(&ident)));
                    }
                }
                continue;
            }
            if k.eq_ignore_ascii_case("animation") {
                let names = parse_animation_names(&v_str);
                if !names.is_empty() {
                    attrs.push(format!(
                        "{}=\"{}\"",
                        MOTION_ATTR,
                        escape_html(&names.join(" "))
                    ));
                }
                continue;
            }
            if node.tag == "widget" && (k.eq_ignore_ascii_case("src") || k.eq_ignore_ascii_case("props")) {
                let widget_val = v_str.trim();
                if !widget_val.is_empty() {
                    if k.eq_ignore_ascii_case("src") {
                        attrs.push(format!("data-nova-widget-src=\"{}\"", escape_html(widget_val)));
                    } else {
                        attrs.push(format!("data-nova-widget-props=\"{}\"", escape_html(widget_val)));
                    }
                }
                continue;
            }
            if node.tag == "widget" && k.eq_ignore_ascii_case("hydration") {
                let strategy = v_str.trim().to_lowercase();
                if strategy == "idle" || strategy == "visible" {
                    attrs.push(format!("data-nova-widget-hydration=\"{}\"", strategy));
                }
                continue;
            }
            if node.tag == "stylesheet" && k.eq_ignore_ascii_case("src") {
                let css_val = v_str.trim();
                if !css_val.is_empty() {
                    let css_esc = escape_html(css_val);
                    attrs.push("rel=\"stylesheet\"".to_string());
                    attrs.push(format!("href=\"{}\"", css_esc));
                    attrs.push(format!("data-nova-css-src=\"{}\"", css_esc));
                }
                continue;
            }
            let html_name = nova_attribute_to_html_name(k);
            let safe_name = match sanitize_attribute_name(&html_name) {
                Some(n) => n,
                None => continue,
            };
            // Interpolation: emit the runtime template attribute + the binding
            // list, then render the initial resolved value (TS order kept).
            let var_names = interpolation_names(&v_str);
            if !var_names.is_empty() {
                attrs.push(format!(
                    "data-nova-tmpl-{}=\"{}\"",
                    escape_html(&safe_name),
                    escape_html(&v_str)
                ));
                for var_name in &var_names {
                    binding_parts.push(format!("{}:{}", safe_name, var_name));
                }
            }
            let mut raw_val = v_str.clone();
            for var_name in &var_names {
                if let Some(resolved) = resolve_value(var_name, &scope) {
                    let needle = format!("{{{}}}", var_name);
                    raw_val = raw_val.replace(&needle, &js_string(&resolved));
                }
            }

            let sanitized = sanitize_attribute_value(&html_name.to_lowercase(), &raw_val);
            if !sanitized.is_empty() {
                attrs.push(format!("{}=\"{}\"", escape_html(&safe_name), sanitized));
            }
        }

        // Styles: responsive-override keys go to the page stylesheet (slice 4
        // registry) â€” the renderNode-direct path here has no active page
        // registry, so like the TS renderer they are simply dropped now.
        // Document mode (`page_registry` set, `compileToHtml`): a node with
        // any responsive override emits `data-nv-r` and NO inline style â€”
        // base decls land in the stylesheet too (cascade ordering).
        let mut inline_style_html: Option<String> = None;
        let mut registry_selector: Option<String> = None;
        if let Some(reg) = self.page_registry.as_mut() {
            registry_selector = reg.collect(node);
            if registry_selector.is_none() {
                let valid_styles: Vec<String> = node
                    .styles
                    .iter()
                    .filter_map(|(k, v)| {
                        if split_responsive_style_key(k).is_some() {
                            return None;
                        }
                        let prop = sanitize_css_property_name(k)?;
                        let val = sanitize_css_value(&attr_value_string(v));
                        if val.is_empty() {
                            return None;
                        }
                        Some(format!("{}: {}", prop, val))
                    })
                    .collect();
                if !valid_styles.is_empty() {
                    inline_style_html = Some(format!("style=\"{}\"", valid_styles.join("; ")));
                }
            }
        } else {
            let valid_styles: Vec<String> = node
            .styles
            .iter()
            .filter_map(|(k, v)| {
                if split_responsive_style_key(k).is_some() {
                    return None;
                }
                let prop = sanitize_css_property_name(k)?;
                let val = sanitize_css_value(&attr_value_string(v));
                if val.is_empty() {
                    None
                } else {
                    Some(format!("{}: {}", prop, val))
                }
            })
            .collect();
        if !valid_styles.is_empty() {
            inline_style_html = Some(format!("style=\"{}\"", valid_styles.join("; ")));
        }
        }
        if let Some(sel) = registry_selector {
            attrs.push(format!("data-nv-r=\"{}\"", escape_html(&sel)));
        } else if let Some(style_attr) = inline_style_html {
            attrs.push(style_attr);
        }

        let mut content = String::new();
        let mut content_bound_vars: Vec<String> = Vec::new();
        let mut content_vars: Vec<String> = Vec::new();
        let mut raw_content_tmpl = String::new();

        let raw_content = node
            .attributes
            .get("content")
            .or_else(|| node.attributes.get("label"));
        if let Some(v) = raw_content {
            let raw_content_str = attr_value_string(v);
            content_vars = interpolation_names(&raw_content_str);
            raw_content_tmpl = raw_content_str.clone();
            let mut resolved_content = raw_content_str.clone();
            for var_name in &content_vars {
                if !content_bound_vars.contains(var_name) {
                    content_bound_vars.push(var_name.clone());
                }
                if let Some(resolved) = resolve_value(var_name, &scope) {
                    let needle = format!("{{{}}}", var_name);
                    resolved_content = resolved_content.replace(&needle, &js_string(&resolved));
                }
            }
            let piece = if is_script_tag {
                resolved_content
            } else {
                escape_html(&resolved_content)
            };
            content.push_str(&piece);
        }

        if !content_bound_vars.is_empty() {
            for v in &content_bound_vars {
                binding_parts.push(format!("content:{}", v));
            }
            if !content_vars.is_empty() {
                attrs.push(format!(
                    "data-nova-tmpl=\"{}\"",
                    escape_html(&raw_content_tmpl)
                ));
            }
        }
        if !binding_parts.is_empty() {
            attrs.push(format!(
                "data-nova-bind=\"{}\"",
                escape_html(&binding_parts.join(","))
            ));
        }
        if table_controller {
            attrs.push("data-nova-table".to_string());
        }

        let attr_str = if attrs.is_empty() {
            String::new()
        } else {
            format!(" {}", attrs.join(" "))
        };
        if is_void {
            return Ok(format!("<{}{} />", element_html_tag, attr_str));
        }

        let saved_table_depth = self.table_depth;
        if node.tag == "table" {
            self.table_depth = saved_table_depth + 1;
        }
        for child in &node.children {
            if is_script_tag {
                continue;
            }
            content.push_str(&self.render_node(
                child,
                state,
                props,
                node.tag == "table" && child.tag == "for",
                expansion_depth,
            )?);
        }
        self.table_depth = saved_table_depth;

        if let Some(html) = render_nova_component(node, &content, self.bridge) {
            return Ok(html);
        }
        Ok(format!(
            "<{}{}>{}</{}>",
            element_html_tag, attr_str, content, element_html_tag
        ))
    }

    /// The `if` directive: both branches are emitted; the active branch is
    /// rendered inline inside `data-nova-if-content`, the rest becomes the
    /// runtime's two `<template>` handles.
    fn render_if(
        &mut self,
        node: &ElementNode,
        state: &Scope,
        props: &Scope,
        expansion_depth: usize,
    ) -> Result<String, RenderError> {
        let scope = merged_scope(state, props);
        let cond_expr = node
            .attributes
            .get("condition")
            .map(attr_value_string)
            .unwrap_or_default()
            .trim()
            .to_string();
        let cond_result = evaluate_condition(&cond_expr, &scope);

        let mut then_children: Vec<ElementNode> = Vec::new();
        let mut else_children: Vec<ElementNode> = Vec::new();
        for child in &node.children {
            if child.tag == "else" {
                else_children.extend(child.children.iter().cloned());
            } else {
                then_children.push(child.clone());
            }
        }

        let mut render_branch = |children: &[ElementNode]| -> Result<String, RenderError> {
            let mut out = String::new();
            for child in children {
                out.push_str(&self.render_node(child, state, props, false, expansion_depth)?);
            }
            Ok(out)
        };
        let then_inner = render_branch(&then_children)?;
        let else_inner = render_branch(&else_children)?;
        let active = if cond_result { &then_inner } else { &else_inner };
        let bridge_attr = if self.bridge && !node.id.is_empty() {
            format!(" data-nova-id=\"{}\"", escape_html(&node.id))
        } else {
            String::new()
        };
        Ok(format!(
            "<div data-nova-if=\"{}\"{} style=\"display: contents;\"><div data-nova-if-content>{}</div><template data-nova-branch=\"then\">{}</template><template data-nova-branch=\"else\">{}</template></div>",
            escape_html(&cond_expr),
            bridge_attr,
            active,
            then_inner,
            else_inner
        ))
    }

    /// The `for` directive: the active body + the runtime template; `virtual`
    /// truncates the active body to the first 20 items.
    fn render_for(
        &mut self,
        node: &ElementNode,
        state: &Scope,
        props: &Scope,
        table_row_loop: bool,
        expansion_depth: usize,
    ) -> Result<String, RenderError> {
        let each_var = node
            .attributes
            .get("each")
            .map(attr_value_string)
            .unwrap_or_else(|| "item".to_string())
            .trim()
            .to_string();
        let each_var = if each_var.is_empty() { "item".to_string() } else { each_var };
        let in_expr = node
            .attributes
            .get("in")
            .map(attr_value_string)
            .unwrap_or_default()
            .trim()
            .to_string();

        let virtual_height = node
            .attributes
            .get("virtual")
            .map(|v| js_number(&attr_value_string(v)))
            .unwrap_or(f64::NAN);
        let is_virtual = virtual_height.is_finite() && virtual_height > 0.0;
        let raw_overscan = node
            .attributes
            .get("overscan")
            .map(|v| js_number(&attr_value_string(v)))
            .unwrap_or(f64::NAN);
        let virtual_overscan = if raw_overscan.is_finite() && raw_overscan >= 0.0 {
            raw_overscan
        } else {
            3.0
        };
        let mut virtual_attrs = String::new();
        if is_virtual {
            virtual_attrs.push_str(&format!(
                " data-nova-virtual=\"{}\" data-nova-virtual-overscan=\"{}\"",
                num_str(virtual_height),
                num_str(virtual_overscan)
            ));
        }

        let scope = merged_scope(state, props);
        let collection: Vec<Value> = match resolve_value(&in_expr, &scope) {
            None => Vec::new(),
            Some(Value::Number(n)) => {
                let count = n.as_f64().unwrap_or(f64::NAN).floor().max(0.0) as usize;
                (0..count).map(|i| Value::from((i + 1) as f64)).collect()
            }
            Some(Value::Array(arr)) => arr,
            Some(Value::Object(map)) => map.values().cloned().collect(),
            Some(_) => Vec::new(),
        };

        let mut render_body = |items: Option<&[Value]>| -> Result<String, RenderError> {
            let count = items.map(|i| i.len()).unwrap_or(1);
            let mut body = String::new();
            for idx in 0..count {
                let item = items.map(|i| i[idx].clone());
                let mut loop_scope = scope.clone();
                if let Some(it) = item {
                    scope_insert_or_replace(&mut loop_scope, &each_var, it);
                }
                // `index` stays undefined when the body is the bare template.
                if items.is_some() {
                    scope_insert_or_replace(&mut loop_scope, "index", Value::from(idx as f64));
                    scope_insert_or_replace(
                        &mut loop_scope,
                        &format!("{}_index", each_var),
                        Value::from(idx as f64),
                    );
                }
                for child in &node.children {
                    body.push_str(&self.render_node(child, &loop_scope, props, false, expansion_depth)?);
                }
            }
            Ok(body)
        };

        let initial_items: Option<Vec<Value>> = if is_virtual {
            Some(collection.iter().take(20).cloned().collect())
        } else {
            Some(collection)
        };
        let active_body = render_body(initial_items.as_deref())?;
        let template_body = render_body(None)?;

        let bridge_attr = if self.bridge && !node.id.is_empty() {
            format!(" data-nova-id=\"{}\"", escape_html(&node.id))
        } else {
            String::new()
        };
        if table_row_loop {
            Ok(format!(
                "<tbody data-nova-for=\"{}\" data-nova-each=\"{}\"{} data-nova-for-table-body{}>{active_body}<template data-nova-for-body>{template_body}</template></tbody>",
                escape_html(&in_expr),
                escape_html(&each_var),
                bridge_attr,
                virtual_attrs
            ))
        } else {
            Ok(format!(
                "<div data-nova-for=\"{}\" data-nova-each=\"{}\"{}{} style=\"display: {display};\"><div data-nova-for-content>{active_body}</div><template data-nova-for-body>{template_body}</template></div>",
                escape_html(&in_expr),
                escape_html(&each_var),
                bridge_attr,
                virtual_attrs,
                display = if is_virtual { "block" } else { "contents" },
            ))
        }
    }
}

/// `renderNovaComponent` for the static slice (motion names are unfiltered â€”
/// the page carries no motion document in slice 1).
fn render_nova_component(node: &ElementNode, inner_html: &str, bridge: bool) -> Option<String> {
    let tag = node.tag.to_lowercase();
    if !NOVA_COMPONENT_TAGS.contains(&tag.as_str()) {
        return None;
    }
    let raw = |name: &str| -> String {
        node.attributes
            .get(name)
            .map(attr_value_string)
            .unwrap_or_default()
    };

    let author_class = raw("class").trim().to_string();
    let class_attr = |base: &str| -> String {
        if author_class.is_empty() {
            base.to_string()
        } else {
            format!("{} {}", base, escape_html(&author_class))
        }
    };
    let id_attr = || -> String {
        let id_raw = raw("id");
        let id = id_raw.trim();
        if id.is_empty() {
            String::new()
        } else {
            format!(" id=\"{}\"", escape_html(id))
        }
    };
    let motion_attr = || -> String {
        let value = node.attributes.get("animation").map(attr_value_string).unwrap_or_default();
        let names = parse_animation_names(&value);
        if names.is_empty() {
            return String::new();
        }
        format!(" {}=\"{}\"", MOTION_ATTR, escape_html(&names.join(" ")))
    };
    let bridge_attr = if bridge && !node.id.is_empty() {
        format!(" data-nova-id=\"{}\"", escape_html(&node.id))
    } else {
        String::new()
    };

    if tag == "dialog" {
        let dialog_id = raw("id").trim().to_string();
        let title = raw("title").trim().to_string();
        let title_id = if dialog_id.is_empty() { String::new() } else { format!("{}-title", dialog_id) };
        let open = raw("open").trim().to_lowercase() == "true";
        let label = if title.is_empty() { raw("label").trim().to_string() } else { title };
        let mut s = String::new();
        s.push_str("<div");
        s.push_str(&id_attr());
        s.push_str(&bridge_attr);
        s.push_str(" class=\"");
        s.push_str(&class_attr("nova-dialog"));
        s.push_str("\" data-nova-component=\"dialog\"");
        if !dialog_id.is_empty() {
            s.push_str(&format!(" data-nova-dialog=\"{}\"", escape_html(&dialog_id)));
        }
        if open {
            s.push_str(" data-nova-dialog-open=\"true\"");
        }
        s.push_str(" role=\"dialog\" aria-modal=\"true\"");
        if !title_id.is_empty() {
            s.push_str(&format!(" aria-labelledby=\"{}\"", escape_html(&title_id)));
        }
        if !open {
            s.push_str(" hidden");
        }
        s.push('>');
        s.push_str("<div class=\"nova-dialog-backdrop\" data-nova-dialog-backdrop></div>");
        s.push_str("<div class=\"nova-dialog-panel\" data-nova-dialog-focus tabindex=\"-1\">");
        s.push_str("<div class=\"nova-dialog-header\">");
        if !title_id.is_empty() {
            s.push_str(&format!(
                "<h3 class=\"nova-dialog-title\" id=\"{}\">{}</h3>",
                escape_html(&title_id),
                escape_html(&label)
            ));
        }
        s.push_str("<button type=\"button\" class=\"nova-dialog-close\" data-nova-dialog-close aria-label=\"Close\">\u{d7}</button>");
        s.push_str("</div>");
        s.push_str(&format!("<div class=\"nova-dialog-body\">{}</div>", inner_html));
        s.push_str("</div>");
        s.push_str("</div>");
        return Some(s);
    }

    if tag == "icon" {
        let icon_name = raw("name").trim().to_lowercase();
        let size_raw: f64 = raw("size").trim().parse().unwrap_or(f64::NAN);
        let size = if size_raw.is_finite() && size_raw > 0.0 && size_raw <= 512.0 { size_raw } else { 20.0 };
        let icon = find_nova_icon(&icon_name);
        let title = raw("title").trim().to_string();
        let label = raw("label").trim().to_string();
        let a11y = if !title.is_empty() || !label.is_empty() {
            format!(
                " role=\"img\" aria-label=\"{}\"",
                escape_html(if title.is_empty() { &label } else { &title })
            )
        } else {
            " aria-hidden=\"true\"".to_string()
        };
        if let Some(icon) = icon {
            let mut body = String::new();
            if let Some(p) = icon.path {
                body.push_str(&format!("<path d=\"{}\"></path>", escape_html(p)));
            }
            if let Some(p) = icon.path2 {
                body.push_str(&format!("<path d=\"{}\"></path>", escape_html(p)));
            }
            if let Some(p) = icon.path3 {
                body.push_str(&format!("<path d=\"{}\"></path>", escape_html(p)));
            }
            if let Some((cx, cy, r)) = icon.circle {
                body.push_str(&format!(
                    "<circle cx=\"{}\" cy=\"{}\" r=\"{}\"></circle>",
                    num_str(cx),
                    num_str(cy),
                    num_str(r)
                ));
            }
            if let Some((x1, y1, x2, y2)) = icon.line {
                body.push_str(&format!(
                    "<line x1=\"{}\" y1=\"{}\" x2=\"{}\" y2=\"{}\"></line>",
                    num_str(x1),
                    num_str(y1),
                    num_str(x2),
                    num_str(y2)
                ));
            }
            if let Some((x1, y1, x2, y2)) = icon.line2 {
                body.push_str(&format!(
                    "<line x1=\"{}\" y1=\"{}\" x2=\"{}\" y2=\"{}\"></line>",
                    num_str(x1),
                    num_str(y1),
                    num_str(x2),
                    num_str(y2)
                ));
            }
            if let Some((x1, y1, x2, y2)) = icon.line3 {
                body.push_str(&format!(
                    "<line x1=\"{}\" y1=\"{}\" x2=\"{}\" y2=\"{}\"></line>",
                    num_str(x1),
                    num_str(y1),
                    num_str(x2),
                    num_str(y2)
                ));
            }
            let mut s = String::new();
            s.push_str("<svg");
            s.push_str(&id_attr());
            s.push_str(&bridge_attr);
            s.push_str(" class=\"");
            s.push_str(&class_attr(&format!("nova-icon nova-icon--{}", icon.name)));
            s.push_str("\" width=\"");
            s.push_str(&num_str(size));
            s.push_str("\" height=\"");
            s.push_str(&num_str(size));
            s.push_str("\" viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\"");
            s.push_str(" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\"");
            s.push_str(&format!(" data-nova-icon=\"{}\"", escape_html(icon.name)));
            s.push_str(&a11y);
            s.push_str(&motion_attr());
            s.push('>');
            s.push_str(&body);
            s.push_str("</svg>");
            return Some(s);
        }
        // Unknown name: a dashed circle naming what the author wrote.
        let mut s = String::new();
        s.push_str("<svg");
        s.push_str(&id_attr());
        s.push_str(&bridge_attr);
        s.push_str(" class=\"");
        s.push_str(&class_attr("nova-icon nova-icon--unknown"));
        s.push_str("\" width=\"");
        s.push_str(&num_str(size));
        s.push_str("\" height=\"");
        s.push_str(&num_str(size));
        s.push_str("\" viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\"");
        s.push_str(" stroke-width=\"2\" stroke-dasharray=\"3 3\"");
        s.push_str(&format!(" data-nova-icon=\"{}\"", escape_html(&icon_name)));
        s.push_str(&a11y);
        s.push('>');
        s.push_str("<circle cx=\"12\" cy=\"12\" r=\"8\"></circle></svg>");
        return Some(s);
    }

    if tag == "badge" {
        let tone_raw = raw("tone").trim().to_lowercase();
        let tone = if NOVA_BADGE_TONES.contains(&tone_raw.as_str()) { tone_raw } else { "neutral".to_string() };
        let text_raw = raw("text");
        let label_raw = raw("label");
        let text = if !text_raw.is_empty() {
            text_raw
        } else if !label_raw.is_empty() {
            label_raw
        } else {
            raw("content")
        };
        let mut s = String::new();
        s.push_str("<span");
        s.push_str(&id_attr());
        s.push_str(&bridge_attr);
        s.push_str(" class=\"");
        s.push_str(&class_attr(&format!("nova-badge nova-badge--{}", tone)));
        s.push_str("\" data-nova-component=\"badge\"");
        s.push_str(&motion_attr());
        s.push_str(&format!(">{}</span>", escape_html(&text)));
        return Some(s);
    }

    if tag == "stat" {
        let label = raw("label");
        let value = raw("value");
        let delta = raw("delta");
        let delta_raw = raw("deltaTone").trim().to_lowercase();
        let delta_tone = if NOVA_DELTA_TONES.contains(&delta_raw.as_str()) { delta_raw } else { "up".to_string() };
        let mut s = String::new();
        s.push_str("<div");
        s.push_str(&id_attr());
        s.push_str(&bridge_attr);
        s.push_str(" class=\"");
        s.push_str(&class_attr("nova-stat"));
        s.push_str("\" data-nova-component=\"stat\"");
        s.push_str(&motion_attr());
        s.push('>');
        if !label.is_empty() {
            s.push_str(&format!("<span class=\"nova-stat-label\">{}</span>", escape_html(&label)));
        }
        if !value.is_empty() {
            s.push_str(&format!("<span class=\"nova-stat-value\">{}</span>", escape_html(&value)));
        }
        if !delta.is_empty() {
            s.push_str(&format!(
                "<span class=\"nova-stat-delta nova-stat-delta--{}\">{}</span>",
                delta_tone,
                escape_html(&delta)
            ));
        }
        s.push_str("</div>");
        return Some(s);
    }

    if tag == "field" {
        let label = raw("label");
        let help = raw("help");
        let error = raw("error");
        let for_id = raw("for").trim().to_string();
        let mut s = String::new();
        s.push_str("<div");
        s.push_str(&id_attr());
        s.push_str(&bridge_attr);
        s.push_str(" class=\"");
        s.push_str(&class_attr("nova-field"));
        s.push_str("\" data-nova-component=\"field\"");
        s.push_str(&motion_attr());
        s.push('>');
        if !label.is_empty() {
            s.push_str("<label class=\"nova-field-label\"");
            if !for_id.is_empty() {
                s.push_str(&format!(" for=\"{}\"", escape_html(&for_id)));
            }
            s.push_str(&format!(">{}</label>", escape_html(&label)));
        }
        s.push_str(&format!("<div class=\"nova-field-control\">{}</div>", inner_html));
        if !help.is_empty() {
            s.push_str(&format!("<p class=\"nova-field-help\">{}</p>", escape_html(&help)));
        }
        if !error.is_empty() {
            s.push_str(&format!("<p class=\"nova-field-error\" role=\"alert\">{}</p>", escape_html(&error)));
        }
        s.push_str("</div>");
        return Some(s);
    }

    // card
    let title = raw("title");
    let subtitle = raw("subtitle");
    let footer = raw("footer");
    let mut s = String::new();
    s.push_str("<div");
    s.push_str(&id_attr());
    s.push_str(&bridge_attr);
    s.push_str(" class=\"");
    s.push_str(&class_attr("nova-card"));
    s.push_str("\" data-nova-component=\"card\"");
    s.push_str(&motion_attr());
    s.push('>');
    if !title.is_empty() || !subtitle.is_empty() {
        s.push_str("<div class=\"nova-card-header\">");
        if !title.is_empty() {
            s.push_str(&format!("<h3 class=\"nova-card-title\">{}</h3>", escape_html(&title)));
        }
        if !subtitle.is_empty() {
            s.push_str(&format!("<p class=\"nova-card-subtitle\">{}</p>", escape_html(&subtitle)));
        }
        s.push_str("</div>");
    }
    s.push_str(&format!("<div class=\"nova-card-body\">{}</div>", inner_html));
    if !footer.is_empty() {
        s.push_str(&format!("<div class=\"nova-card-footer\">{}</div>", escape_html(&footer)));
    }
    s.push_str("</div>");
    Some(s)
}

/// Render a parsed `.nv` source to its static HTML fragment. Diagnostics do
/// not block the render (they never have â€” the TS side renders partial trees
/// too); the dynamic slice gate is the only refusal.
pub fn render_source_html(source: &str) -> Result<String, (String, String)> {
    render_source_html_with(source, &Vec::new())
}

/// Like `render_source_html` but with the initial scope (props/state values,
/// insertion-ordered; the TS `mergeScope(props, state, stores)` order).
pub fn render_source_html_with(
    source: &str,
    scope: &Scope,
) -> Result<String, (String, String)> {
    render_source_html_runtime(source, scope, None)
}

/// The full entry point: a scope plus an optional component resolver.
pub fn render_source_html_runtime(
    source: &str,
    scope: &Scope,
    resolver: Option<ComponentResolver>,
) -> Result<String, (String, String)> {
    html_body_for_document(source, scope, resolver, false).map(|(html, _)| html)
}

/// `compileToHtml`'s body render with the responsive stylesheet registry
/// active (beginRender always enables it) and the studio-bridge id mode
/// matching `options.enableStudioBridge`. Returns the fragment plus the
/// collected registry (`buildResponsiveCss()` source).
pub fn html_body_for_document(
    source: &str,
    scope: &Scope,
    resolver: Option<ComponentResolver>,
    bridge: bool,
) -> Result<(String, ResponsiveRegistry), (String, String)> {
    use crate::parse_source;
    let parsed = parse_source(source);
    let root = parsed
        .root
        .ok_or_else(|| ("dynamic".to_string(), "no renderable root".to_string()))?;
    let mut renderer = HtmlRenderer::new();
    renderer.resolver = resolver;
    renderer.bridge = bridge;
    let registry = ResponsiveRegistry::new();
    renderer.page_registry = Some(registry);
    match renderer.render_node(&root, scope, &Vec::new(), false, 0) {
        Ok(html) => Ok((html, renderer.page_registry.take().unwrap_or_default())),
        Err(RenderError::Dynamic(why)) => Err(("dynamic".to_string(), why)),
    }
}

/// JSON stress helper for the differential harness: render an AST already
/// transported as the kernel's own JSON shape.
#[allow(dead_code)]
fn value_to_node(v: &Value) -> Option<ElementNode> {
    let obj = v.as_object()?;
    let tag = obj.get("tag")?.as_str()?.to_string();
    let mut node = ElementNode {
        id: obj.get("id").and_then(|x| x.as_str()).unwrap_or("").to_string(),
        tag,
        ..Default::default()
    };
    if let Some(Value::Object(attrs)) = obj.get("attributes") {
        for (k, val) in attrs {
            node.attributes.set(k.clone(), json_to_attr(val));
        }
    }
    if let Some(Value::Object(styles)) = obj.get("styles") {
        for (k, val) in styles {
            node.styles.set(k.clone(), json_to_attr(val));
        }
    }
    if let Some(Value::Array(children)) = obj.get("children") {
        for c in children {
            node.children.push(value_to_node(c)?);
        }
    }
    Some(node)
}

fn json_to_attr(v: &Value) -> AttrValue {
    match v {
        Value::Bool(b) => AttrValue::Bool(*b),
        Value::Number(n) => AttrValue::Num(n.as_f64().unwrap_or(0.0)),
        _ => AttrValue::Str(v.as_str().unwrap_or("").to_string()),
    }
}
