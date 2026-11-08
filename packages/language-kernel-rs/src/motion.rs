//! `@nova/motion`'s `validateMotion` port: the project motion document
//! validation behind `POST /__nova_api/motion`. The TS validator never throws.
//!
//! Invalid input produces `NOVA-MOT-1001`/`1003`/`1004`-shaped diagnostics
//! with the exact ids/severities/fingerprints, and the normalized motion
//! document drops every animation that an error diagnostic flagged.
//!
use serde_json::{json, Map, Value};

/// The TS `MOTION_TRIGGERS`.
pub const MOTION_TRIGGERS: [&str; 5] = ["load", "scroll", "hover", "click", "focus"];

/// The compositor-cheap properties (the NOVA-PERF-9002 exemptions).
const COMPOSITOR_FRIENDLY: [&str; 8] = [
    "transform",
    "opacity",
    "filter",
    "backdrop-filter",
    "color",
    "background-color",
    "border-color",
    "box-shadow",
];

/// TS `MotionValidationResult`.
pub struct MotionValidation {
    pub valid: bool,
    pub motion: Option<Value>,
    pub diagnostics: Vec<Value>,
}

/// TS `motDiagnostic` (the shape + fingerprint contract; the `tags` key only
/// exists on the performance code, everything else stays `undefined`).
fn mot_diagnostic(
    code: &str,
    severity: &str,
    title: &str,
    message: &str,
    uri: &str,
    revision: u64,
    fingerprint_key: &str,
) -> Value {
    let error = severity == "error";
    let mut map = Map::new();
    map.insert(
        "id".to_string(),
        json!("diag-motion-".to_string() + fingerprint_key),
    );
    map.insert("code".to_string(), json!(code));
    map.insert("severity".to_string(), json!(severity));
    map.insert("impact".to_string(), json!(if error { "blocking" } else { "degraded" }));
    map.insert(
        "recovery".to_string(),
        json!(if error { "needs-user-action" } else { "continue" }),
    );
    map.insert("origin".to_string(), json!("nova-motion"));
    map.insert("title".to_string(), json!(title));
    map.insert("message".to_string(), json!(message));
    map.insert(
        "fingerprint".to_string(),
        json!(format!("fp:{}:{}:{}", code, uri, fingerprint_key)),
    );
    map.insert("projectRevision".to_string(), json!(revision));
    map.insert("primary".to_string(), json!({ "uri": uri, "start": 0, "end": 0 }));
    if code == "NOVA-PERF-9002" {
        map.insert("tags".to_string(), json!(["performance"]));
    }
    Value::Object(map)
}

/// `/^\d+(?:\.\d+)?$/` as a number-literal scanner (the regexes are hand
/// rolled because the crate stays dependency-free).
fn is_number_literal(text: &str) -> bool {
    let (int_part, frac_part) = match text.split_once('.') {
        Some((head, tail)) => (head, Some(tail)),
        None => (text, None),
    };
    !int_part.is_empty()
        && int_part.bytes().all(|b| b.is_ascii_digit())
        && frac_part
            .map(|tail| !tail.is_empty() && tail.bytes().all(|b| b.is_ascii_digit()))
            .unwrap_or(true)
}

/// TS `isValidDuration`: a finite non-negative number, or `"12.5ms"` /
/// `"0.3s"` shape strings.
fn is_valid_duration(value: Option<&Value>) -> bool {
    match value {
        Some(Value::Number(n)) => n.as_f64().map(|f| f.is_finite() && f >= 0.0).unwrap_or(false),
        Some(Value::String(s)) => {
            let trimmed = s.trim();
            let (head, has_unit) = if let Some(stripped) = trimmed.strip_suffix("ms") {
                (stripped, true)
            } else if let Some(stripped) = trimmed.strip_suffix('s') {
                (stripped, true)
            } else {
                (trimmed, false)
            };
            has_unit && is_number_literal(head)
        }
        _ => false,
    }
}

/// TS `CSS_IDENT_RE` (`/^[A-Za-z_][A-Za-z0-9_-]*$/`).
fn is_css_ident(name: &str) -> bool {
    let mut chars = name.chars();
    match chars.next() {
        Some(c) if c.is_ascii_alphabetic() || c == '_' => {}
        _ => return false,
    }
    chars.all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

/// TS `CSS_PROP_RE` (`/^-?[A-Za-z][A-Za-z0-9-]*$/`).
fn is_css_property(prop: &str) -> bool {
    let mut chars = prop.chars();
    match chars.next() {
        Some('-') => {}
        Some(c) if c.is_ascii_alphabetic() => {
            return chars.all(|c| c.is_ascii_alphanumeric() || c == '-')
        }
        _ => return false,
    }
    match chars.next() {
        Some(c) if c.is_ascii_alphabetic() => {}
        _ => return false,
    }
    chars.all(|c| c.is_ascii_alphanumeric() || c == '-')
}

/// TS `PERCENT_RE` (`/^\d+(?:\.\d+)?%$/`).
fn is_percent(text: &str) -> bool {
    match text.strip_suffix('%') {
        Some(head) => is_number_literal(head),
        None => false,
    }
}

/// TS `sanitizeCssProperty` (the trimmed valid property, or None).
fn sanitize_css_property(prop: &str) -> Option<String> {
    let trimmed = prop.trim();
    is_css_property(trimmed).then(|| trimmed.to_string())
}

/// TS `String(value)` semantics (objects collapse to `[object Object]`,
/// nested arrays flatten comma-joined).
fn ts_string_of(value: &Value) -> String {
    match value {
        Value::String(s) => s.clone(),
        Value::Number(n) => n.to_string(),
        Value::Bool(b) => b.to_string(),
        Value::Null => "null".to_string(),
        Value::Object(_) => "[object Object]".to_string(),
        Value::Array(items) => items.iter().map(ts_string_of).collect::<Vec<_>>().join(","),
    }
}

/// TS `sanitizeCssValue` (the dangerous scheme/expression checks kick to
/// `initial`, then the character strip).
pub fn sanitize_css_value(value: &Value) -> String {
    let str_value = ts_string_of(value).trim().to_string();
    let dangerous = has_sequence(&str_value, b"javascript", b':')
        || has_sequence(&str_value, b"expression", b'(')
        || {
            // /url\s*\(\s*['"]?(data|javascript|vbscript):/i
            let lower = str_value.to_ascii_lowercase();
            let mut start = 0;
            loop {
                let Some(found) = find_sub(lower.as_bytes()[start..].to_vec().as_slice(), b"url")
                else {
                    break false;
                };
                let head = lower.as_bytes();
                let mut i = start + found + 3;
                while i < head.len() && (head[i] as char).is_ascii_whitespace() {
                    i += 1;
                }
                if i < head.len() && (head[i] == b'\'' || head[i] == b'"') {
                    i += 1;
                }
                let after = &head[i.min(head.len())..];
                let scheme_block = |what: &str| {
                    find_sub(after, what.as_bytes()).map(|offset| {
                        let end = offset + what.len();
                        end < after.len() && after[end] == b':'
                    }) == Some(true)
                };
                if scheme_block("data") || scheme_block("javascript") || scheme_block("vbscript") {
                    break true;
                }
                start += found + 1;
                if start >= head.len() {
                    break false;
                }
            }
        };
    if dangerous {
        return "initial".to_string();
    }
    str_value
        .chars()
        .filter(|c| !matches!(c, ';' | '"' | '\'' | '{' | '}' | '<' | '>'))
        .collect::<String>()
        .replace("/*", "")
}

/// TS `sanitizeIdent`: every char outside `[A-Za-z0-9_-]` becomes `-`.
pub fn sanitize_ident(name: &str) -> String {
    name.chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '_' || c == '-' {
                c
            } else {
                '-'
            }
        })
        .collect()
}

/// Whether `needle` (case-insensitive) appears followed by optional
/// whitespace and `follow` (the `/needle\s*follow/i` family of checks).
pub fn has_sequence(ci_text: &str, needle: &[u8], follow: u8) -> bool {
    let lower = ci_text.to_ascii_lowercase();
    let bytes = lower.as_bytes();
    let mut start = 0;
    while let Some(found) = find_sub(&bytes[start..], needle) {
        let mut i = start + found + needle.len();
        while i < bytes.len() && (bytes[i] as char).is_ascii_whitespace() {
            i += 1;
        }
        if i < bytes.len() && bytes[i] == follow {
            return true;
        }
        start += found + 1;
    }
    false
}

pub fn find_sub(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack.windows(needle.len()).position(|window| window == needle)
}

pub fn expensive_properties_of_json(animations: &[Value]) -> Vec<String> {
    let mut found: Vec<String> = Vec::new();
    for animation in animations {
        for keyframe in animation["keyframes"].as_array().map(|a| a.as_slice()).unwrap_or(&[]) {
            for prop in keyframe["properties"]
                .as_object()
                .map(|o| o.keys().collect::<Vec<_>>())
                .unwrap_or_default()
            {
                if !COMPOSITOR_FRIENDLY.contains(&prop.trim().to_ascii_lowercase().as_str()) {
                    let lowered = prop.trim().to_ascii_lowercase();
                    if !found.contains(&lowered) {
                        found.push(lowered);
                    }
                }
            }
        }
    }
    found.sort();
    found
}

/// TS `validateMotion`: the never-throws validator with the exact
/// diagnostics, in order, and the normalized document (invalid animations
/// skipped, `valid` = no error-severity diagnostic).
pub fn validate_motion(raw: Option<&Value>, uri: &str, project_revision: u64) -> MotionValidation {
    let mut diagnostics: Vec<Value> = Vec::new();
    let Some(raw) = raw else {
        return MotionValidation {
            valid: true,
            motion: Some(json!({ "animations": [] })),
            diagnostics,
        };
    };
    if !raw.is_object() || raw.is_array() {
        diagnostics.push(mot_diagnostic(
            "NOVA-MOT-1001",
            "error",
            "Malformed motion document",
            "The `motion` field must be an object with an `animations` array.",
            uri,
            project_revision,
            "shape",
        ));
        return MotionValidation { valid: false, motion: None, diagnostics };
    }
    if let Some(animations_value) = raw.get("animations") {
        if !animations_value.is_array() {
            diagnostics.push(mot_diagnostic(
                "NOVA-MOT-1001",
                "error",
                "Malformed motion document",
                "`motion.animations` must be an array.",
                uri,
                project_revision,
                "animations-shape",
            ));
            return MotionValidation { valid: false, motion: None, diagnostics };
        }
    }

    let mut animations: Vec<Value> = Vec::new();
    let mut seen: Vec<String> = Vec::new();
    let raw_animations = raw
        .get("animations")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();

    for (index, entry) in raw_animations.iter().enumerate() {
        let Some(entry) = entry.as_object() else {
            diagnostics.push(mot_diagnostic(
                "NOVA-MOT-1001",
                "error",
                "Malformed animation",
                &format!("Animation at index {} must be an object.", index),
                uri,
                project_revision,
                &format!("anim-{}-shape", index),
            ));
            continue;
        };
        let owned = Value::Object(entry.clone());
        let name = owned["name"].as_str().map(|s| s.trim().to_string()).unwrap_or_default();
        if name.is_empty() || !is_css_ident(&name) {
            diagnostics.push(mot_diagnostic(
                "NOVA-MOT-1001",
                "error",
                "Invalid animation name",
                &format!(
                    "Animation at index {} needs a valid CSS-identifier name (letters, digits, '-', '_').",
                    index
                ),
                uri,
                project_revision,
                &format!("anim-{}-name", index),
            ));
            continue;
        }
        if seen.contains(&name) {
            diagnostics.push(mot_diagnostic(
                "NOVA-MOT-1004",
                "warning",
                "Duplicate animation name",
                &format!(
                    "Animation name '{}' is defined more than once; the last definition wins.",
                    name
                ),
                uri,
                project_revision,
                &format!("anim-dup-{}", name),
            ));
        }
        seen.push(name.clone());

        if !is_valid_duration(owned.get("duration")) {
            diagnostics.push(mot_diagnostic(
                "NOVA-MOT-1001",
                "error",
                "Invalid animation duration",
                &format!(
                    "Animation '{}' has an invalid duration (use milliseconds or a CSS time like \"0.3s\").",
                    name
                ),
                uri,
                project_revision,
                &format!("anim-{}-duration", name),
            ));
            continue;
        }

        let delay = owned.get("delay");
        if delay.is_some() && !is_valid_duration(delay) {
            diagnostics.push(mot_diagnostic(
                "NOVA-MOT-1001",
                "error",
                "Invalid animation delay",
                &format!(
                    "Animation '{}' has an invalid delay (use milliseconds or a CSS time like \"0.2s\").",
                    name
                ),
                uri,
                project_revision,
                &format!("anim-{}-delay", name),
            ));
            continue;
        }

        let trigger_raw = owned.get("trigger").cloned().unwrap_or_else(|| json!("load"));
        let trigger_invalid =
            !trigger_raw.is_string() || !trigger_raw.as_str().is_some_and(|s| MOTION_TRIGGERS.contains(&s));
        if trigger_invalid {
            diagnostics.push(mot_diagnostic(
                "NOVA-MOT-1003",
                "warning",
                "Invalid animation trigger",
                &format!(
                    "Animation '{}' uses an unknown trigger; defaulting to \"load\". Supported: {}.",
                    name,
                    MOTION_TRIGGERS.join(", ")
                ),
                uri,
                project_revision,
                &format!("anim-{}-trigger", name),
            ));
        }
        let trigger = trigger_raw.as_str().filter(|s| MOTION_TRIGGERS.contains(s)).unwrap_or("load");

        let keyframes_raw = owned.get("keyframes").and_then(|v| v.as_array());
        let missing_keyframes =
            keyframes_raw.map(|k| k.is_empty()).unwrap_or(true);
        if missing_keyframes {
            diagnostics.push(mot_diagnostic(
                "NOVA-MOT-1001",
                "error",
                "Missing keyframes",
                &format!("Animation '{}' must define at least one keyframe.", name),
                uri,
                project_revision,
                &format!("anim-{}-keyframes", name),
            ));
            continue;
        }

        let mut keyframes: Vec<Value> = Vec::new();
        let mut keyframe_error = false;
        for (kf_index, kf) in keyframes_raw.expect("checked above").iter().enumerate() {
            let Some(frame) = kf.as_object() else {
                keyframe_error = true;
                diagnostics.push(mot_diagnostic(
                    "NOVA-MOT-1001",
                    "error",
                    "Malformed keyframe",
                    &format!("Animation '{}' keyframe {} must be an object.", name, kf_index),
                    uri,
                    project_revision,
                    &format!("anim-{}-kf-{}", name, kf_index),
                ));
                continue;
            };
            let held = Value::Object(frame.clone());
            let offset = held.get("offset");
            let offset_valid = match offset {
                Some(Value::Number(n)) => n
                    .as_f64()
                    .map(|f| f.is_finite() && (0.0..=1.0).contains(&f))
                    .unwrap_or(false),
                Some(Value::String(s)) => s == "from" || s == "to" || is_percent(s),
                _ => false,
            };
            if !offset_valid {
                keyframe_error = true;
                diagnostics.push(mot_diagnostic(
                    "NOVA-MOT-1001",
                    "error",
                    "Invalid keyframe offset",
                    &format!(
                        "Animation '{}' keyframe {} has an invalid offset (use 0..1, \"0%\"..\"100%\", \"from\" or \"to\").",
                        name, kf_index
                    ),
                    uri,
                    project_revision,
                    &format!("anim-{}-kf-{}-offset", name, kf_index),
                ));
            }
            let Some(props) = held.get("properties").and_then(|p| p.as_object()) else {
                keyframe_error = true;
                diagnostics.push(mot_diagnostic(
                    "NOVA-MOT-1001",
                    "error",
                    "Empty keyframe",
                    &format!(
                        "Animation '{}' keyframe {} must set at least one property.",
                        name, kf_index
                    ),
                    uri,
                    project_revision,
                    &format!("anim-{}-kf-{}-props", name, kf_index),
                ));
                continue;
            };
            if props.is_empty() {
                keyframe_error = true;
                diagnostics.push(mot_diagnostic(
                    "NOVA-MOT-1001",
                    "error",
                    "Empty keyframe",
                    &format!(
                        "Animation '{}' keyframe {} must set at least one property.",
                        name, kf_index
                    ),
                    uri,
                    project_revision,
                    &format!("anim-{}-kf-{}-props", name, kf_index),
                ));
                continue;
            }
            let mut clean: Map<String, Value> = Map::new();
            for (prop, value) in props {
                if sanitize_css_property(prop).is_none() {
                    keyframe_error = true;
                    diagnostics.push(mot_diagnostic(
                        "NOVA-MOT-1001",
                        "error",
                        "Invalid keyframe property",
                        &format!(
                            "Animation '{}' keyframe {} animates an invalid property name '{}'.",
                            name, kf_index, prop
                        ),
                        uri,
                        project_revision,
                        &format!("anim-{}-kf-{}-prop-{}", name, kf_index, prop),
                    ));
                    continue;
                }
                let cleaned = match value {
                    Value::Number(n) => json!(n.clone()),
                    Value::String(s) => json!(s.clone()),
                    Value::Bool(b) => json!(b.to_string()),
                    Value::Null => json!("null"),
                    other => json!(other.to_string()),
                };
                clean.insert(prop.clone(), cleaned);
            }
            let mut frame_doc = Map::new();
            frame_doc.insert("offset".to_string(), offset.cloned().unwrap_or(Value::Null));
            frame_doc.insert("properties".to_string(), Value::Object(clean));
            if let Some(easing) = held.get("easing").filter(|e| e.is_string()) {
                frame_doc.insert("easing".to_string(), easing.clone());
            }
            keyframes.push(Value::Object(frame_doc));
        }
        if keyframe_error {
            continue;
        }

        let iterations = match owned.get("iterations") {
            Some(Value::String(s)) if s == "infinite" => json!("infinite"),
            Some(Value::Number(n)) if n.as_f64().map(|f| f >= 0.0).unwrap_or(false) => {
                json!(n.clone())
            }
            _ => json!(1),
        };
        let direction = owned
            .get("direction")
            .and_then(|v| v.as_str())
            .filter(|d| {
                ["normal", "reverse", "alternate", "alternate-reverse"].contains(d)
            })
            .unwrap_or("normal");
        let fill = owned
            .get("fill")
            .and_then(|v| v.as_str())
            .filter(|f| ["none", "forwards", "backwards", "both"].contains(f))
            .unwrap_or("none");
        let def = json!({
            "name": name,
            "keyframes": keyframes,
            "duration": owned.get("duration").cloned().unwrap_or(json!(0)),
            "delay": delay.cloned().filter(|v| !v.is_null()).unwrap_or(json!(0)),
            "easing": owned.get("easing").filter(|v| v.is_string()).cloned().unwrap_or(json!("ease")),
            "iterations": iterations,
            "direction": direction,
            "fill": fill,
            "trigger": trigger,
        });
        let expensive = expensive_properties_of_json(std::slice::from_ref(&def));
        if !expensive.is_empty() {
            diagnostics.push(mot_diagnostic(
                "NOVA-PERF-9002",
                "warning",
                "Expensive animation",
                &format!(
                    "Animation '{}' animates {} which can trigger layout/paint; prefer transform and opacity.",
                    name,
                    expensive.join(", ")
                ),
                uri,
                project_revision,
                &format!("anim-{}-expensive", name),
            ));
        }
        animations.push(def);
    }

    let valid = !diagnostics.iter().any(|d| d["severity"] == "error");
    MotionValidation {
        valid,
        motion: Some(json!({ "animations": animations })),
        diagnostics,
    }
}

/// TS `keyframesName` (the CSS identifier the compiler emits).
pub fn keyframes_name(name: &str) -> String {
    format!("nv-kf-{}", sanitize_ident(name))
}
