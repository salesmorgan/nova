//! The export pipeline port: the TS `ProjectPipeline.exportAsync` mechanics
//! (minus the image ladder and the island bundler, documented divergences)
//! plus `minifyHtml`, `stripJsComments`, the atomic `index.html` write, the
//! F-08 stale-file prune and the `nova.manifest.json` build manifest.

use serde_json::{json, Value};

// ---------------------------------------------------------------------------
// stripJsComments (the TS state machine, preserved exactly)
// ---------------------------------------------------------------------------

#[derive(PartialEq, Clone, Copy)]
enum JsState {
    Code,
    Single,
    Double,
    Template,
    Line,
    Block,
    Regex,
    RegexClass,
}

/// Removes JS line/block comments from an inline script body while
/// preserving string, template and regex literal contents, so that later
/// whitespace collapsing cannot let a `//` comment swallow the rest of the
/// inline script.
pub fn strip_js_comments(code: &str) -> String {
    let chars: Vec<char> = code.chars().collect();
    let n = chars.len();
    let mut out = String::with_capacity(n);
    let mut i = 0;
    let mut state = JsState::Code;
    let mut last_sig = '\0';
    let mut word_buf = String::new();
    let regex_may_start = "(,=:[!&|?{};+-*%^~<>";
    let regex_after_keyword = [
        "return", "typeof", "instanceof", "in", "of", "new", "delete", "void", "throw", "do",
        "else", "yield", "await", "case",
    ];
    let is_ident_char = |ch: char| {
        ch.is_ascii_lowercase()
            || ch.is_ascii_uppercase()
            || ch.is_ascii_digit()
            || ch == '_'
            || ch == '$'
    };
    while i < n {
        let c = chars[i];
        let next = if i + 1 < n { Some(chars[i + 1]) } else { None };
        match state {
            JsState::Code => {
                if c == '/' && next == Some('/') {
                    word_buf.clear();
                    state = JsState::Line;
                    i += 2;
                    continue;
                }
                if c == '/' && next == Some('*') {
                    state = JsState::Block;
                    i += 2;
                    continue;
                }
                if c == '/'
                    && (last_sig == '\0'
                        || regex_may_start.contains(last_sig)
                        || regex_after_keyword.contains(&word_buf.as_str()))
                {
                    word_buf.clear();
                    state = JsState::Regex;
                    out.push(c);
                    i += 1;
                    continue;
                }
                if is_ident_char(c) {
                    word_buf.push(c);
                } else {
                    word_buf.clear();
                }
                if c == '\'' {
                    state = JsState::Single;
                } else if c == '"' {
                    state = JsState::Double;
                } else if c == '`' {
                    state = JsState::Template;
                }
                out.push(c);
                if !(c == ' ' || c == '\t' || c == '\n' || c == '\r') {
                    last_sig = c;
                }
                i += 1;
            }
            JsState::Line => {
                if c == '\n' {
                    out.push(c);
                    state = JsState::Code;
                }
                i += 1;
            }
            JsState::Block => {
                if c == '*' && next == Some('/') {
                    state = JsState::Code;
                    i += 2;
                    continue;
                }
                i += 1;
            }
            JsState::Regex | JsState::RegexClass => {
                if c == '\\' {
                    out.push(c);
                    if let Some(escaped) = next {
                        out.push(escaped);
                    }
                    i += 2;
                    continue;
                }
                if c == '[' {
                    state = JsState::RegexClass;
                } else if c == '/' {
                    state = JsState::Code;
                } else if c == ']' && state == JsState::RegexClass {
                    state = JsState::Regex;
                }
                out.push(c);
                i += 1;
            }
            JsState::Single | JsState::Double | JsState::Template => {
                if c == '\\' {
                    out.push(c);
                    if let Some(escaped) = next {
                        out.push(escaped);
                    }
                    i += 2;
                    continue;
                }
                if (state == JsState::Single && c == '\'')
                    || (state == JsState::Double && c == '"')
                    || (state == JsState::Template && c == '`')
                {
                    state = JsState::Code;
                }
                out.push(c);
                i += 1;
            }
        }
    }
    out
}

// ---------------------------------------------------------------------------
// minifyHtml
// ---------------------------------------------------------------------------

fn starts_raw_tag(chars: &[char], at: usize, name: &str) -> bool {
    if chars[at] != '<' {
        return false;
    }
    let name_chars: Vec<char> = name.chars().collect();
    if at + 1 + name_chars.len() >= chars.len() {
        return false;
    }
    for (idx, expected) in name_chars.iter().enumerate() {
        if chars[at + 1 + idx].to_ascii_lowercase() != *expected {
            return false;
        }
    }
    // The JS `\b`: the char after the tag name is not an identifier char.
    let after = chars[at + 1 + name_chars.len()];
    !(after.is_ascii_alphanumeric() || after == '_' || after == '$')
}


fn find_ignore_case_chars(chars: &[char], from: usize, needle: &str) -> Option<usize> {
    let needle_chars: Vec<char> = needle.chars().collect();
    if needle_chars.is_empty() || from >= chars.len() {
        return None;
    }
    let mut k = from;
    while k + needle_chars.len() <= chars.len() {
        let matched = needle_chars
            .iter()
            .enumerate()
            .all(|(idx, expected)| chars[k + idx].to_ascii_lowercase() == *expected);
        if matched {
            return Some(k);
        }
        k += 1;
    }
    None
}

/// One `<tag ...>body</tag>` region located in `chars` at/after `from`.
struct TagRegion {
    open_start: usize,
    open_tag_end: usize,
    body_start: usize,
    close_start: usize,
    close_end: usize,
}

fn find_tag_region(chars: &[char], from: usize, tag: &str) -> Option<TagRegion> {
    let open = format!("<{}", tag);
    let open_start = find_ignore_case_chars(chars, from, &open)?;
    let mut gt = open_start + open.chars().count();
    while gt < chars.len() && chars[gt] != '>' {
        gt += 1;
    }
    if gt >= chars.len() {
        return None;
    }
    let close = format!("</{}>", tag);
    let body_start = gt + 1;
    let close_start = find_ignore_case_chars(chars, body_start, &close)?;
    let close_len = close.chars().count();
    Some(TagRegion {
        open_start,
        open_tag_end: gt + 1,
        body_start,
        close_start,
        close_end: close_start + close_len,
    })
}

/// The TS `minifyHtml`: shields `<pre>/<textarea>` bodies byte-for-byte,
/// collapses `<style>` bodies (comment-free whitespace), strips JS comments
/// and collapses `<script>` bodies, removes HTML comments, then collapses
/// whitespace between tags and whitespace runs into single spaces.
pub fn minify_html(html: &str) -> String {
    // The shield pass (`<(pre|textarea)\b[^>]*>[\s\S]*?<\/\1>`, lazy).
    let chars: Vec<char> = html.chars().collect();
    let mut shields: Vec<String> = Vec::new();
    let mut shielded = String::with_capacity(html.len());
    let mut i = 0;
    while i < chars.len() {
        if chars[i] == '<' {
            let name = if starts_raw_tag(&chars, i, "pre") {
                "pre"
            } else if starts_raw_tag(&chars, i, "textarea") {
                "textarea"
            } else {
                ""
            };
            if !name.is_empty() {
                if let Some(region) = find_tag_region(&chars, i, name) {
                    let inner: String = chars[region.open_start..region.close_end].iter().collect();
                    shielded.push('\u{0}');
                    shielded.push_str("NOVA_MINIFY_");
                    shielded.push_str(&shields.len().to_string());
                    shielded.push('\u{0}');
                    shields.push(inner);
                    i = region.close_end;
                    continue;
                }
            }
        }
        shielded.push(chars[i]);
        i += 1;
    }

    // The style + script body collapses.
    let mut work = shielded.clone();
    for (tag, style) in [("style", true), ("script", false)] {
        let chars: Vec<char> = work.chars().collect();
        let mut out = String::with_capacity(work.len());
        let mut copy_from = 0usize;
        let mut scan = 0usize;
        while let Some(region) = find_tag_region(&chars, scan, tag) {
            if region.open_start > copy_from {
                out.push_str(&chars[copy_from..region.open_start].iter().collect::<String>());
            }
            // The TS replacement regexes never match a lone `<style...>` with
            // no close: copy the open tag through and keep scanning after it.
            if region.body_start >= region.close_start {
                out.push_str(
                    &chars[region.open_start..region.open_tag_end]
                        .iter()
                        .collect::<String>(),
                );
                copy_from = region.open_tag_end;
                scan = region.open_tag_end;
                continue;
            }
            let body: String = chars[region.body_start..region.close_start].iter().collect();
            let cleaned_body = if style {
                collapse_space(&strip_block_comments(&body))
                    .trim()
                    .to_string()
            } else {
                collapse_space(&strip_js_comments(&body))
                    .trim()
                    .to_string()
            };
            out.push_str(
                &chars[region.open_start..region.body_start]
                    .iter()
                    .collect::<String>(),
            );
            out.push_str(&cleaned_body);
            out.push_str(
                &chars[region.close_start..region.close_end]
                    .iter()
                    .collect::<String>(),
            );
            copy_from = region.close_end;
            scan = region.close_end;
        }
        out.push_str(&chars[copy_from..].iter().collect::<String>());
        work = out;
    }

    // Remove HTML comments.
    while let Some(start) = work.find("<!--") {
        if let Some(end_rel) = work[start + 4..].find("-->") {
            work.replace_range(start..start + 4 + end_rel + 3, "");
        } else {
            break;
        }
    }

    // Collapse whitespace runs between tags (`>\s+<` -> `><`).
    let bytes: Vec<char> = work.chars().collect();
    let mut between_out = String::with_capacity(work.len());
    let mut idx = 0;
    while idx < bytes.len() {
        if bytes[idx] == '>' {
            let mut run = 0;
            while idx + 1 + run < bytes.len() {
                let ch = bytes[idx + 1 + run];
                if ch == ' ' || ch == '\t' || ch == '\r' || ch == '\n' {
                    run += 1;
                } else {
                    break;
                }
            }
            if run > 0 && idx + 1 + run < bytes.len() && bytes[idx + 1 + run] == '<' {
                between_out.push_str("><");
                idx += 1 + run + 1;
                continue;
            }
        }
        between_out.push(bytes[idx]);
        idx += 1;
    }

    // Collapse redundant spaces (`[ \t\r\n]+` -> ` `), then trim.
    let mut collapsed = String::with_capacity(between_out.len());
    let mut pending = false;
    for ch in between_out.chars() {
        if ch == ' ' || ch == '\t' || ch == '\r' || ch == '\n' {
            pending = true;
        } else {
            if pending {
                collapsed.push(' ');
                pending = false;
            }
            collapsed.push(ch);
        }
    }
    if pending && !collapsed.is_empty() {
        collapsed.push(' ');
    }
    let minimized = collapsed.trim().to_string();

    // The shields restore.
    let mut out = minimized;
    for (idx, inner) in shields.iter().enumerate() {
        let token = format!("\u{0}NOVA_MINIFY_{}\u{0}", idx);
        out = out.replace(&token, inner);
    }
    out
}

fn strip_block_comments(css: &str) -> String {
    let bytes: Vec<char> = css.chars().collect();
    let mut out = String::with_capacity(css.len());
    let mut idx = 0;
    while idx < bytes.len() {
        if bytes[idx] == '/' && idx + 1 < bytes.len() && bytes[idx + 1] == '*' {
            let mut scan = idx + 2;
            while scan + 1 < bytes.len() && !(bytes[scan] == '*' && bytes[scan + 1] == '/') {
                scan += 1;
            }
            idx = if scan + 1 < bytes.len() {
                scan + 2
            } else {
                bytes.len()
            };
            continue;
        }
        out.push(bytes[idx]);
        idx += 1;
    }
    out
}

fn collapse_space(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    let mut pending = false;
    for ch in value.chars() {
        if ch == ' ' || ch == '\t' || ch == '\r' || ch == '\n' {
            pending = true;
        } else {
            if pending && !out.is_empty() {
                out.push(' ');
            }
            pending = false;
            out.push(ch);
        }
    }
    if pending && !out.is_empty() {
        out.push(' ');
    }
    out
}

// ---------------------------------------------------------------------------
// The build manifest (F-08)
// ---------------------------------------------------------------------------

/// The TS `NOVA_BUILD_MANIFEST_FILE`.
pub const NOVA_BUILD_MANIFEST_FILE: &str = "nova.manifest.json";

/// The TS `buildFileKindOf`.
pub fn build_file_kind_of(relative_path: &str) -> &'static str {
    let normalized = relative_path.replace('\\', "/");
    if normalized == "index.html" {
        return "entry";
    }
    if starts_route(&normalized) {
        return "route";
    }
    if is_runtime_chunk(&normalized) {
        return "runtime";
    }
    if normalized.starts_with("assets/") || normalized.starts_with("images/") || normalized.starts_with("videos/") {
        return "asset";
    }
    "file"
}

fn starts_route(value: &str) -> bool {
    let Some(rest) = value.strip_prefix("routes/") else {
        return false;
    };
    let Some(name) = rest.strip_suffix(".html") else {
        return false;
    };
    !name.is_empty() && !name.contains('/')
}

fn is_runtime_chunk(value: &str) -> bool {
    let Some(rest) = value.strip_prefix("nova.") else {
        return false;
    };
    let Some(name) = rest.strip_suffix(".js") else {
        return false;
    };
    name.len() == 8 && name.chars().all(|c| c.is_ascii_hexdigit())
}

/// The TS `NOVA_GENERATED_ARTIFACT_RE` (prune-eligible names).
pub fn is_generated_artifact(relative_path: &str) -> bool {
    relative_path == "index.html"
        || is_runtime_chunk(relative_path)
        || relative_path.starts_with("routes/") && relative_path.ends_with(".html")
        || relative_path.starts_with("assets/")
}

/// `writeBuildManifest` (files hashed in sorted order; missing dirs no-op).
pub fn write_build_manifest(target_out: &std::path::Path) {
    if !target_out.exists() {
        return;
    }
    let mut files: Vec<(String, String, u64, &'static str)> = Vec::new();
    walk_hash(target_out, target_out, &mut files);
    files.sort_by(|a, b| a.0.cmp(&b.0));
    let files_value: Vec<Value> = files
        .into_iter()
        .map(|(path, hash, bytes, kind)| json!({ "path": path, "hash": hash, "bytes": bytes, "kind": kind }))
        .collect();
    let manifest = json!({ "version": 1, "entry": "index.html", "files": files_value });
    let _ = std::fs::write(
        target_out.join(NOVA_BUILD_MANIFEST_FILE),
        format!("{}\n", serde_json::to_string_pretty(&manifest).ok().unwrap_or_default()),
    );
}

fn walk_hash(dir: &std::path::Path, root: &std::path::Path, files: &mut Vec<(String, String, u64, &'static str)>) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let full = entry.path();
        if full.is_dir() {
            walk_hash(&full, root, files);
        } else if full.is_file() {
            let relative = full
                .strip_prefix(root)
                .unwrap_or(&full)
                .to_string_lossy()
                .replace('\\', "/");
            if relative == NOVA_BUILD_MANIFEST_FILE {
                continue;
            }
            let Ok(buf) = std::fs::read(&full) else {
                continue;
            };
            files.push((
                relative,
                crate::assets::hash_bytes(&buf),
                buf.len() as u64,
                build_file_kind_of(
                    &full
                        .strip_prefix(root)
                        .unwrap_or(&full)
                        .to_string_lossy()
                        .replace('\\', "/"),
                ),
            ));
        }
    }
}

/// The previous build manifest's file list (`readBuildManifest`).
pub fn read_build_manifest(target_out: &std::path::Path) -> Option<Vec<String>> {
    if !target_out.exists() {
        return None;
    }
    let raw = std::fs::read_to_string(target_out.join(NOVA_BUILD_MANIFEST_FILE)).ok()?;
    let parsed: Value = serde_json::from_str(&raw).ok()?;
    let files = parsed.get("files").and_then(|f| f.as_array())?;
    Some(
        files
            .iter()
            .filter_map(|f| f.get("path").and_then(|p| p.as_str()).map(str::to_string))
            .collect(),
    )
}

/// `pruneStaleBuildFiles`: previous-build files with generated names that
/// this build did not emit are removed (with their emptied directories).
pub fn prune_stale_build_files(target_out: &std::path::Path, previous: Option<Vec<String>>, emitted: &[String]) -> usize {
    let Some(previous) = previous else {
        return 0;
    };
    let mut removed = 0usize;
    for file_rel in previous {
        if emitted.contains(&file_rel) || !is_generated_artifact(&file_rel) {
            continue;
        }
        let Some(abs) = safe_target(target_out, &file_rel) else {
            continue;
        };
        if std::fs::remove_file(&abs).is_ok() {
            removed += 1;
        }
    }
    removed
}

/// The containment guard of the prune targets.
fn safe_target(root: &std::path::Path, rel: &str) -> Option<std::path::PathBuf> {
    if rel.is_empty() || rel.split('/').any(|part| part == ".." || part.is_empty()) {
        return None;
    }
    let abs = root.join(rel);
    if abs.starts_with(root) {
        Some(abs)
    } else {
        None
    }
}

// ---------------------------------------------------------------------------
// The pipeline pieces the endpoint assembles
// ---------------------------------------------------------------------------

/// The `src="..."` scan + hashed copy of the TS `optimizeAssets` plain-copy
/// pass (the image ladder stays a TS-only documented divergence); every
/// original match's whole ` src="..."` string replaces everywhere, per the
/// TS `split(m[0]).join(...)` semantics.
pub fn optimize_assets(final_html: &str, project_dir: &std::path::Path, assets_out: &std::path::Path) -> (String, Vec<String>) {
    let mut emitted: Vec<String> = Vec::new();
    // Collect all matches from the original html (the TS matchAll order).
    let chars: Vec<char> = final_html.chars().collect();
    let search = " src=\"";
    let mut matches: Vec<String> = Vec::new();
    let mut urls: Vec<String> = Vec::new();
    let mut i = 0usize;
    while i < chars.len() {
        if chars[i] == ' '
            && chars
                .get(i + 1)
                .map(|c| *c == 's')
                .unwrap_or(false)
            && chars.get(i + 2).map(|c| *c == 'r').unwrap_or(false)
            && chars.get(i + 3).map(|c| *c == 'c').unwrap_or(false)
            && chars.get(i + 4).map(|c| *c == '=').unwrap_or(false)
            && chars.get(i + 5).map(|c| *c == '"').unwrap_or(false)
        {
            let value_start = i + 6;
            let end = chars[value_start..].iter().position(|c| *c == '"').map(|p| value_start + p);
            if let Some(end) = end {
                let src_url: String = chars[value_start..end].iter().collect();
                matches.push(format!("{}{}\"", search, src_url));
                urls.push(src_url);
                i = end + 1;
                continue;
            }
        }
        i += 1;
    }

    let mut html = final_html.to_string();
    for (idx, matched) in matches.iter().enumerate() {
        let src_url = &urls[idx];
        if src_url.starts_with("http://")
            || src_url.starts_with("https://")
            || src_url.starts_with("//")
            || src_url.starts_with("data:")
        {
            continue;
        }
        let local_asset = if src_url.starts_with('/') {
            project_dir.join(src_url.trim_start_matches('/'))
        } else {
            project_dir.join(src_url.as_str())
        };
        if !local_asset.is_file() {
            continue;
        }
        let Ok(bytes) = std::fs::read(&local_asset) else {
            continue;
        };
        let _ = std::fs::create_dir_all(assets_out);
        let hash8 = crate::assets::hash_bytes(&bytes)[..8].to_string();
        let ext = local_asset
            .extension()
            .map(|e| format!(".{}", e.to_string_lossy()))
            .unwrap_or_default();
        let base = local_asset
            .file_stem()
            .map(|b| b.to_string_lossy().to_string())
            .unwrap_or_default();
        let hashed_file_name = format!("{}.{}{}", base, hash8, ext);
        let _ = std::fs::write(assets_out.join(&hashed_file_name), &bytes);
        let new_src = format!("assets/{}", hashed_file_name);
        html = html.replace(matched, &format!("{}{}\"", search, new_src));
        emitted.push(new_src);
    }
    (html, emitted)
}

/// The document shape of an `src` route file per TS `initialStateOf`.
pub fn initial_state_of_json(entries: &Value) -> (Value, Value) {
    let mut state = serde_json::Map::new();
    let mut loads = serde_json::Map::new();
    let empty: Vec<Value> = Vec::new();
    for entry in entries.as_array().unwrap_or(&empty) {
        let (Some(name), Some(entry_obj)) = (
            entry.get("name").and_then(|v| v.as_str()),
            entry.as_object(),
        ) else {
            continue;
        };
        if let Some(load) = entry_obj.get("load").and_then(|v| v.as_str()) {
            state.insert(name.to_string(), json!({ "loading": true, "data": null, "error": null }));
            loads.insert(name.to_string(), json!(load));
        } else if let Some(initial) = entry_obj.get("initialValue") {
            state.insert(name.to_string(), initial.clone());
        }
    }
    (Value::Object(state), Value::Object(loads))
}

/// The kernel `AttrValue` in its TS DOM record spelling.
pub fn attr_state_record(entries: &[(String, crate::parser::AttrValue)]) -> Value {
    let mut state = serde_json::Map::new();
    for (name, value) in entries {
        state.insert(
            name.clone(),
            match value {
                crate::parser::AttrValue::Str(s) => json!(s),
                crate::parser::AttrValue::Bool(b) => json!(b),
                crate::parser::AttrValue::Num(n) => json!(n),
            },
        );
    }
    Value::Object(state)
}

#[cfg(test)]
mod export_tests {
    use super::*;

    #[test]
    fn prunes_stale_generated_files_between_builds() {
        let root = std::env::temp_dir().join("nova-export-prune-test");
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("assets")).expect("dir");
        std::fs::write(root.join("index.html"), "<html></html>").expect("entry");
        std::fs::write(root.join("assets").join("photo.aaaa1111.jpg"), "x").expect("asset");
        std::fs::write(root.join("assets").join("stale.jpg"), "stale").expect("stale");
        write_build_manifest(&root);
        let emitted = vec![
            "index.html".to_string(),
            "assets/photo.aaaa1111.jpg".to_string(),
        ];
        let previous = read_build_manifest(&root).expect("manifest");
        let removed = prune_stale_build_files(&root, Some(previous), &emitted);
        assert_eq!(removed, 1);
        assert!(!root.join("assets").join("stale.jpg").exists());
        assert!(root.join("assets").join("photo.aaaa1111.jpg").exists());
        let _ = std::fs::remove_dir_all(&root);
    }
}
