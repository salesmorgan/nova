//! The native dev server (the break-away, step 3, slice 1): a tokio HTTP
//! server that mirrors the preview path of the TypeScript `DevServer` for the
//! standalone entry file (`@nova/web-engine` `DevServer.start`): every GET
//! route renders the entry `.nv` fresh (parse + `render_node`, the kernel's
//! own engines), serves the last good preview with `X-Nova-Status:
//! stale-preview` when the render fails, and falls back to the byte-identical
//! "Nova Build Diagnostics" page when no previous preview exists.
//! `/__nova_live` is the SSE live-reload channel (`data: connected`, then
//! `data: reload` on every update), `/__nova_api/status` the status JSON, and
//! `POST /__nova_api/reload` (a slice-1 extension that replaces the file
//! watcher: slice 2 adds watching) applies new source to the running server.
//! Refused for now (documented server slices): the Studio page and API, the
//! project pipeline and islands bundling. The `compileToHtml` document wrap
//! (slice 4) is ported: `compose_document` mirrors the TS `wrapHtml` shell
//! byte-for-byte (dark default palette, no manifest tokens/scripts/fonts/
//! motion/replay), gated by the `tests/kernel_serve.test.ts` differential
//! against the TypeScript `compileToHtml`; the page runtime scripts come from
//! `generated_runtime.rs` (cooked template literals extracted from the TS
//! source by `tools/extract-generated-runtime.js`).

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::broadcast;

use crate::document::{OpRequest, ProjectDocument};
use crate::parser::{AttrValue, ComponentProp, ComponentState, ElementNode};
use crate::print::print_nova_component;
use crate::render::{html_body_for_document, ResponsiveRegistry};
use crate::generated_runtime::{
    ACTION_DISPATCHER_SCRIPT, ANALYTICS_RUNTIME_SCRIPT, AUTH_RUNTIME_SCRIPT, DIALOG_RUNTIME_SCRIPT,
    FLAG_RUNTIME_SCRIPT, ISLANDS_RUNTIME_SCRIPT, LIVE_RELOAD_SCRIPT, MEDIA_RUNTIME_SCRIPT,
    REACTIVITY_RUNTIME_BODY, REPLAY_RUNTIME_SCRIPT, STUDIO_BRIDGE_SCRIPT, STUDIO_SHELL_TEMPLATE,
};
use serde_json::Value;
use serde_json::json;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

pub const RELOAD_CHANNEL_CAPACITY: usize = 16;

/// The TS `DevServer.CAPABILITY_TTL_MS` (F-31): 12 hours, sliding renewal.
pub const CAPABILITY_TTL_SECS: u64 = 12 * 60 * 60;

/// The Studio shell CSP (`STUDIO_CSP`, web-engine 17277).
pub const STUDIO_CSP: &str = "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; frame-src 'self'; frame-ancestors 'self'; object-src 'none'; base-uri 'none'; form-action 'self'";

/// The preview page CSP (`PREVIEW_CSP`, GAP-SEC-04 / PRV-7).
pub const PREVIEW_CSP: &str = "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; frame-ancestors 'self'; object-src 'none'; base-uri 'none'; form-action 'self'";

/// The shared server state: the entry source, the version (the TS
/// `currentVersion`), the last good preview per the single standalone route,
/// and the SSE reload bus.
pub struct DevServerState {
    pub source: RwLock<String>,
    pub version: AtomicU64,
    pub last_good: Mutex<Option<String>>,
    pub request_count: AtomicU64,
    pub started_at: Instant,
    pub title: String,
    pub reload_tx: broadcast::Sender<&'static str>,
    /// The plugin hot-reload bus (`/__nova_api/plugin/hot-reload`): every
    /// successful asset import/remove is broadcast as a
    /// `{type, pluginId, action, path}` event (the TS `DevServer` behavior).
    pub hot_reload_tx: tokio::sync::broadcast::Sender<Value>,
    /// Slice 5: manifest routes (the `nova.toml` `routes` map): preview path
    /// key -> `.nv` file, read fresh from disk on every request like the TS
    /// route flow. Empty -> the TS standalone-entry semantics (every GET
    /// previews the entry source). The table is mutable through the shared
    /// Arc (routes POST records new routes).
    pub routes: std::sync::RwLock<Vec<(String, String)>>,
    /// Slice 3: the project directory `/assets/**` serves `<project>/assets`.
    pub project_dir: Option<PathBuf>,
    /// The shared manifest stores (`manifest.stores`): value stores keep
    /// their initial value; load stores keep the {loading, data, error} shape.
    /// None -> no reactivity runtime (like the TS standalone without stores).
    pub stores: Option<Value>,
    /// The remaining reactivity options of `wrapHtml` (slice 4a).
    pub state: Option<Value>,
    pub contract: Option<Value>,
    pub realtime: Option<Value>,
    pub loads: Option<Value>,
    /// Slice 5 (Studio core): the app identity the Studio page shows
    /// (`manifest.name` when a manifest is in play, else the entry component
    /// name, else "Nova App") and the entry file's basename.
    pub app_name: String,
    pub entry_name: String,
    /// The absolute entry file path (the TS `entryFilePath`): the in-memory
    /// source updates target this file.
    pub entry_path: Option<String>,
    /// F-31 capability gating: enabled by `--studio-gate`, plus the TS
    /// `gateReads` read-gating opt-in.
    pub capability_gating: bool,
    pub capability_gate_reads: bool,
    pub capability_tokens: std::sync::Mutex<HashMap<String, Instant>>,
    /// The splitmix64 state feeding the capability token bytes (std-only;
    /// tokens must differ per boot, not match a CSPRNG).
    pub rng_state: AtomicU64,
    /// The editable document model loaded on demand (the TS `currentDocument`
    /// plus the parse header: the component name, props and state lists the
    /// canonical re-print needs after each visual edit).
    pub document: Mutex<Option<DocumentMemory>>,
}

/// The in-memory document (the TS `this.currentDocument` bundle).
pub struct DocumentMemory {
    pub doc: ProjectDocument,
    pub component_name: String,
    pub props: Vec<ComponentProp>,
    pub state: Vec<ComponentState>,
}

impl DevServerState {
    pub fn new(source: &str, title: &str) -> Self {
        let (reload_tx, _reload_rx_dropped) = broadcast::channel(RELOAD_CHANNEL_CAPACITY);
        let (hot_reload_tx, _hot_reload_rx_dropped) = tokio::sync::broadcast::channel::<Value>(64);
        let seed = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos() as u64)
            .unwrap_or(0x5eed)
            ^ (std::process::id() as u64).wrapping_mul(0x9E3779B97F4A7C15);
        Self {
            source: RwLock::new(source.to_string()),
            version: AtomicU64::new(1),
            last_good: Mutex::new(None),
            request_count: AtomicU64::new(0),
            started_at: Instant::now(),
            title: title.to_string(),
            reload_tx,
            hot_reload_tx,
            routes: std::sync::RwLock::new(Vec::new()),
            project_dir: None,
            stores: None,
            state: None,
            contract: None,
            realtime: None,
            loads: None,
            app_name: "Nova App".to_string(),
            entry_name: "App.nv".to_string(),
            entry_path: None,
            capability_gating: false,
            capability_gate_reads: false,
            capability_tokens: std::sync::Mutex::new(HashMap::new()),
            rng_state: AtomicU64::new(seed),
            document: Mutex::new(None),
        }
    }
}

/// All reactivity option layers of the server state, the `compileToHtml`
/// inputs the TS server assembles per render.
pub(crate) fn reactivity_inputs(state: &DevServerState) -> ReactivityInputs<'_> {
    ReactivityInputs {
        // The TS standalone server has no `enableReactivity` option in play:
        // the runtime switches on through the stores/state key counts
        // (`hasReactivity` in the TS `reactivityScript` composer).
        enable: false,
        stores: state.stores.as_ref(),
        state: state.state.as_ref(),
        contract: state.contract.as_ref(),
        realtime: state.realtime.as_ref(),
        loads: state.loads.as_ref(),
    }
}

/// The Studio page routes (the TS `STUDIO_PATHS`).
const STUDIO_PATHS: [&str; 2] = ["/__nova_studio", "/studio"];

/// Decode the `x-nova-capability` header field of a request head (the split
/// the TS request handler walks; only that one header shapes this slice).
fn capability_header(head: &str) -> Option<String> {
    head.split("\r\n")
        .skip(1)
        .filter_map(|line| line.split_once(':'))
        .find(|(k, _)| k.trim().eq_ignore_ascii_case("x-nova-capability"))
        .map(|(_, v)| v.trim().to_string())
}

/// The splitmix64-round step, seeded at boot. Capability tokens are opaque
/// per-session strings; the kernel generates 32 bytes from the folded state.
fn next_token(state: &DevServerState) -> String {
    let mut bytes = String::with_capacity(44);
    let mut out = [0u8; 32];
    for slot in out.iter_mut() {
        let s = state.rng_state.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let mut z = s.wrapping_add(0x9E3779B97F4A7C15);
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58476D1CE4E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D049BB133111EB);
        z ^= z >> 31;
        *slot = (z & 0xff) as u8;
    }
    base64(&out, &mut bytes);
    bytes
}

/// Standard base64 (RFC 4648, padding included).
fn base64(input: &[u8], out: &mut String) {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = *chunk.get(1).unwrap_or(&0) as u32;
        let b2 = *chunk.get(2).unwrap_or(&0) as u32;
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(T[(n >> 18) as usize & 63] as char);
        out.push(T[(n >> 12) as usize & 63] as char);
        out.push(if chunk.len() > 1 { T[(n >> 6) as usize & 63] as char } else { '=' });
        out.push(if chunk.len() > 2 { T[n as usize & 63] as char } else { '=' });
    }
}

/// Drop expired tokens, like the TS `pruneCapabilityTokens` (returns the
/// number of live tokens).
fn prune_tokens(state: &DevServerState) -> usize {
    let mut tokens = state.capability_tokens.lock().expect("capability tokens");
    let now = Instant::now();
    tokens.retain(|_, expires_at| *expires_at > now);
    tokens.len()
}

/// Issue a token (the TS `issueCapabilityToken`).
fn issue_token(state: &DevServerState) -> String {
    let token = next_token(state);
    let mut tokens = state.capability_tokens.lock().expect("capability tokens");
    tokens.insert(token.clone(), Instant::now() + std::time::Duration::from_secs(CAPABILITY_TTL_SECS));
    token
}

/// `injectCapabilityScript` (F-31): the `<script>window.__NOVA_CAPABILITY__=
/// "...";</script>` fused right after `<head>` so the page's own scripts read
/// it as they parse. No-op when gating is off.
fn inject_capability_script(state: &DevServerState, html: &str) -> String {
    if !state.capability_gating {
        return html.to_string();
    }
    prune_tokens(state);
    {
        let tokens = state.capability_tokens.lock().expect("capability tokens");
        if tokens.is_empty() {
            drop(tokens);
            issue_token(state);
        }
    }
    let token = state
        .capability_tokens
        .lock()
        .expect("capability tokens")
        .keys()
        .next()
        .cloned()
        .expect("a token after issuing");
    let script = format!(
        "<script>window.__NOVA_CAPABILITY__={};</script>",
        serde_json::to_string(&token).expect("token json")
    );
    if html.contains("<head>") {
        html.replacen("<head>", &format!("<head>{}", script), 1)
    } else {
        format!("{}{}", script, html)
    }
}

/// `URL.searchParams.get` semantics for the `?capability=` value: `%XX`
/// decoded as UTF-8 and `+` as space (what `encodeURIComponent` sends).
fn percent_decode_query(value: &str) -> String {
    let bytes = value.as_bytes();
    let mut decoded: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'%' if i + 2 < bytes.len() => {
                let hi = (bytes[i + 1] as char).to_digit(16);
                let lo = (bytes[i + 2] as char).to_digit(16);
                if let (Some(hi), Some(lo)) = (hi, lo) {
                    decoded.push(((hi << 4) | lo) as u8);
                    i += 3;
                } else {
                    decoded.push(b'%');
                    i += 1;
                }
            }
            b'+' => {
                decoded.push(b' ');
                i += 1;
            }
            b => {
                decoded.push(b);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&decoded).into_owned()
}

/// `checkStudioCapability`: `None` when the caller may proceed; otherwise the
/// 401 error text. The header wins, then the `?capability=` query (GET only —
/// EventSource can't set headers). Valid tokens get a sliding renewal.
fn check_capability(state: &DevServerState, req: &ParsedRequest) -> Option<&'static str> {
    if !state.capability_gating {
        return None;
    }
    if req.method == "OPTIONS" {
        return None;
    }
    prune_tokens(state);
    let mut token = req.capability.clone();
    if token.is_none() && req.method == "GET" {
        token = req
            .query
            .as_deref()
            .and_then(|q| {
                q.split('&')
                    .find_map(|pair| pair.split_once('=').filter(|(k, _)| *k == "capability").map(|(_, v)| percent_decode_query(v)))
            });
    }
    match token {
        Some(t) => {
            let mut tokens = state.capability_tokens.lock().expect("capability tokens");
            match tokens.get_mut(&t) {
                Some(meta) => {
                    *meta = Instant::now() + std::time::Duration::from_secs(CAPABILITY_TTL_SECS);
                    None
                }
                None => Some("Unknown or expired capability token"),
            }
        }
        None => Some("Capability token required"),
    }
}

/// `maybeRespondCapability`: write the 401 JSON when denied (returns whether
/// the request was handled).
async fn maybe_respond_capability(
    state: &DevServerState,
    socket: &mut TcpStream,
    req: &ParsedRequest,
) -> bool {
    match check_capability(state, req) {
        None => false,
        Some(error) => {
            write_response(
                socket,
                "401 Unauthorized",
                &json_headers(),
                format!("{{\"success\":false,\"error\":{}}}", serde_json::to_string(error).expect("err"))
                    .as_bytes(),
            )
            .await;
            true
        }
    }
}

/// The studio page (`renderStudioHtml` + `injectCapabilityScript`): the
/// template's static slots are baked into the generated literal; the runtime
/// slots carry the classified markers (U+0001 frames).
fn compose_studio_page(state: &DevServerState) -> String {
    let app = escape_page_text(&state.app_name);
    let entry_raw = state.entry_name.clone();
    let entry = escape_page_text(&entry_raw);
    let page = STUDIO_SHELL_TEMPLATE
        .replace("\u{1}ENTRYJS\u{1}", &js_string_literal(&entry_raw))
        .replace("\u{1}APPHTML\u{1}", &app)
        .replace("\u{1}ENTRYHTML\u{1}", &entry)
        ;
    inject_capability_script(state, &page)
}

/// `jsStringLiteral` (web-engine 626): JSON-encoded with the script-terminator
/// characters neutralized.
fn js_string_literal(value: &str) -> String {
    serde_json::to_string(value)
        .expect("string json")
        .replace('<', "\\u003c")
        .replace('>', "\\u003e")
        .replace('&', "\\u0026")
}

/// `computeTextHash` (diagnostics 1009): two independent FNV-1a 32-bit
/// passes over the UTF-16 code units, hex-rendered 8+8.
pub fn compute_text_hash(text: &str) -> String {
    let units: Vec<u16> = text.encode_utf16().collect();
    fnv1a32(&units, 0x811c9dc5)
        .iter()
        .chain(fnv1a32(&units, 0x811c9dc5 ^ 0x9e3779b9).iter())
        .map(|v| format!("{:08x}", v))
        .collect()
}

fn fnv1a32(units: &[u16], seed: u32) -> [u32; 1] {
    let mut h = seed;
    for unit in units {
        h ^= *unit as u32;
        h = h.wrapping_mul(0x01000193);
    }
    [h]
}

/// The Studio shell headers (`F-31`/GAP-SEC-04, web-engine 18462).
fn studio_headers() -> Vec<(&'static str, &'static str)> {
    vec![
        ("Content-Type", "text/html; charset=utf-8"),
        ("Cache-Control", "no-cache"),
        ("Content-Security-Policy", STUDIO_CSP),
        ("X-Content-Type-Options", "nosniff"),
        ("Referrer-Policy", "same-origin"),
        ("X-Frame-Options", "SAMEORIGIN"),
    ]
}

/// The API CORS headers (`API_CORS_HEADERS`).
fn api_cors_headers() -> Vec<(&'static str, &'static str)> {
    vec![
        ("Access-Control-Allow-Methods", "GET, POST, OPTIONS"),
        ("Access-Control-Allow-Headers", "Content-Type, Authorization"),
    ]
}

/// `listNovaFilesCached`: every `.nv` file under the project, project-relative
/// with `/` separators, sorted (the directory walk replaces the TS cache; the
/// kernel re-walks per request).
fn list_nova_files(root: &std::path::Path, project_dir: &std::path::Path, out: &mut Vec<String>) {
    let Ok(entries) = std::fs::read_dir(root) else { return };
    for entry in entries.flatten() {
        let path = entry.path();
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else { continue };
        if path.is_dir() {
            list_nova_files(&path, project_dir, out);
        } else if name.to_lowercase().ends_with(".nv") {
            if let Ok(rel) = path.strip_prefix(project_dir) {
                out.push(rel.to_string_lossy().replace('\\', "/"));
            }
        }
    }
}

/// `assertPathInside` for the routes POST: the page file must stay inside the
/// project directory (the same canonicalization check `/assets/**` uses).
fn page_file_inside_project(project_dir: &std::path::Path, file: &std::path::Path) -> bool {
    let Ok(root) = std::fs::canonicalize(project_dir) else { return false };
    match std::fs::canonicalize(file) {
        Ok(canon) => canon.starts_with(&root),
        Err(_) => {
            // A not-yet-created file: canonicalize the deepest existing parent.
            let mut probe = file.to_path_buf();
            let mut ok = false;
            while let Some(parent) = probe.parent() {
                if std::fs::canonicalize(parent)
                    .map(|c| c.starts_with(&root))
                    .unwrap_or(false)
                {
                    ok = true;
                    break;
                }
                probe = parent.to_path_buf();
            }
            ok
        }
    }
}

/// Render the entry source with the kernel's own parser + emitter, wrapped in
/// the complete `compileToHtml` document shell (the slice-4 wrap).
fn render_entry(state: &DevServerState) -> Result<String, ()> {
    let source = state.source.read().expect("source lock").clone();
    let scope = document_render_scope(state.stores.as_ref(), state.state.as_ref());
    let (body, registry) = html_body_for_document(&source, &scope, None, true).map_err(|_| ())?;
    let reactivity = reactivity_inputs(state);
    Ok(compose_document(&escape_page_text(&state.title), &body, true, true, &registry, &reactivity))
}

/// The minimal slice-1 page shell (the TS `compileToHtml`/`wrapHtml` document
/// is a later differential slice; the body is the rendered subtree).
pub fn compose_page_html(title: &str, body_html: &str) -> String {
    format!(
        "<!DOCTYPE html>\n<html lang=\"en\">\n<head>\n  <meta charset=\"UTF-8\">\n  <title>{}</title>\n</head>\n<body>\n{}\n</body>\n</html>",
        escape_page_text(title),
        body_html
    )
}

/// `escapeHtml` for the `<title>`.
fn escape_page_text(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for ch in text.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            _ => out.push(ch),
        }
    }
    out
}

/// The effective page palette (the TS `NovaThemePalette`).
struct Palette {
    primary_color: String,
    secondary_color: String,
    accent_color: String,
    background_color: String,
    surface_color: String,
    text_color: String,
    border_color: String,
    muted_color: String,
    on_primary_color: String,
}

/// The TS `defaultPalette(mode)` hardcoded fallbacks (`wrapHtml`).
fn default_palette(mode: &str) -> Palette {
    if mode == "light" {
        Palette {
            primary_color: "#0284c7".to_string(),
            secondary_color: "#6366f1".to_string(),
            accent_color: "#f59e0b".to_string(),
            background_color: "#f8fafc".to_string(),
            surface_color: "#ffffff".to_string(),
            text_color: "#0f172a".to_string(),
            border_color: "#e2e8f0".to_string(),
            muted_color: "#64748b".to_string(),
            on_primary_color: "#ffffff".to_string(),
        }
    } else {
        Palette {
            primary_color: "#38bdf8".to_string(),
            secondary_color: "#818cf8".to_string(),
            accent_color: "#ec4899".to_string(),
            background_color: "#0f172a".to_string(),
            surface_color: "#1e293b".to_string(),
            text_color: "#f8fafc".to_string(),
            border_color: "#334155".to_string(),
            muted_color: "#94a3b8".to_string(),
            on_primary_color: "#0f172a".to_string(),
        }
    }
}

/// The TS `paletteDeclarations(palette)` template literal.
fn palette_declarations(p: &Palette) -> String {
    format!(
        "      --nova-primary: {};\n      --nova-secondary: {};\n      --nova-accent: {};\n      --nova-bg: {};\n      --nova-surface: {};\n      --nova-text: {};\n      --nova-border: {};\n      --nova-muted: {};\n      --nova-on-primary: {};\n",
        p.primary_color,
        p.secondary_color,
        p.accent_color,
        p.background_color,
        p.surface_color,
        p.text_color,
        p.border_color,
        p.muted_color,
        p.on_primary_color
    )
}

/// The reactivity inputs of `wrapHtml` (`options.stores/state/contract/
/// realtime/loads` + `enableReactivity`). Everything optional; all-None is
/// the no-reactivity default.
#[derive(Default)]
pub struct ReactivityInputs<'a> {
    pub enable: bool,
    pub stores: Option<&'a Value>,
    pub state: Option<&'a Value>,
    pub contract: Option<&'a Value>,
    pub realtime: Option<&'a Value>,
    pub loads: Option<&'a Value>,
}

/// `safeJsonForScript` (web-engine index.ts 10289): `JSON.stringify(value ??
/// {})` with `<`/`>`/`&`/U+2028/U+2029 neutralized for script contexts.
fn safe_json_for_script(value: Option<&Value>) -> String {
    let payload = match value {
        Some(v) => v.clone(),
        None => serde_json::json!({}),
    };
    // TS: `null`/`undefined` stringify to "null"/"{}" respectively — the
    // `value ?? {}` fallback only catches `undefined`, which serde models as
    // the None above.
    let base = serde_json::to_string(&payload).unwrap_or_else(|_| "{}".to_string());
    base.replace('<', "\\u003c")
        .replace('>', "\\u003e")
        .replace('&', "\\u0026")
        .replace('\u{2028}', "\\u2028")
        .replace('\u{2029}', "\\u2029")
}

/// The script-safety replacements over an already-serialized JSON blob
/// (stores carry insertion order, so their blobs skip the serde path).
fn safe_json_str(base: &str) -> String {
    base.to_string()
        .replace('<', "\\u003c")
        .replace('>', "\\u003e")
        .replace('&', "\\u0026")
        .replace('\u{2028}', "\\u2028")
        .replace('\u{2029}', "\\u2029")
}
/// A leaf `Value` serialized non-recursively ordered for the top object:
/// (nested values preserve insertion order through serde_json's
/// preserve_order map).
fn value_json(value: &Value) -> String {
    serde_json::to_string(value).unwrap_or_else(|_| "null".to_string())
}

/// `{ key: value, ... }` with an EXACT key order (the TS `Object.assign` /
/// `JSON.stringify` insertion order) — serialized by hand so the
/// {loading, data, error} shapes keep their exact key order.
fn ordered_object_json(entries: &[(String, Value)]) -> String {
    let mut out = String::from("{");
    for (i, (k, v)) in entries.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        out.push_str(&value_json(&Value::String(k.clone())));
        out.push(':');
        out.push_str(&value_json(v));
    }
    out.push('}');
    out
}

/// `initialStoreValues(stores)` (web-engine index.ts 665): a store with a
/// `load` keeps the {loading, data, error} shape; otherwise its initial
/// value (or null). Returns the cooked JSON blob.
fn initial_store_values(stores: Option<&Value>) -> String {
    let mut entries: Vec<(String, Value, bool)> = Vec::new();
    if let Some(Value::Object(map)) = stores {
        for (name, spec) in map.iter() {
            let Some(spec_obj) = spec.as_object() else { continue };
            let load = spec_obj.get("load").and_then(|v| v.as_str()).unwrap_or("");
            if !load.trim().is_empty() {
                entries.push((name.clone(), Value::Null, true));
            } else {
                let value = spec_obj.get("value").cloned().unwrap_or(Value::Null);
                entries.push((name.clone(), value, false));
            }
        }
    }
    let mut out = String::from("{");
    for (i, (name, value, loading)) in entries.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        out.push_str(&value_json(&Value::String(name.clone())));
        out.push(':');
        let leaf = if *loading {
            "{\"loading\":true,\"data\":null,\"error\":null}".to_string()
        } else {
            value_json(value)
        };
        out.push_str(&leaf);
    }
    out.push('}');
    out
}

/// `initialStoreLoads(stores)` (web-engine index.ts 680): only the stores
/// that carry a `load` URL. Returns the cooked JSON blob.
fn initial_store_loads(stores: Option<&Value>) -> String {
    let mut entries: Vec<(String, Value)> = Vec::new();
    if let Some(Value::Object(map)) = stores {
        for (name, spec) in map.iter() {
            let Some(spec_obj) = spec.as_object() else { continue };
            let load = spec_obj.get("load").and_then(|v| v.as_str()).unwrap_or("");
            if !load.trim().is_empty() {
                entries.push((name.clone(), Value::String(load.to_string())));
            }
        }
    }
    ordered_object_json(&entries)
}
/// The render scope `compileToHtml` renders with: `{...stores, ...state}`
/// (mergeScope, web-engine 6797/7124: the store initial values are in scope
/// for every component and the state blob wins on collision).
pub fn document_render_scope(
    stores: Option<&Value>,
    state: Option<&Value>,
) -> crate::render::Scope {
    use crate::render::scope_insert_or_replace;
    let mut out: crate::render::Scope = Vec::new();
    if let Some(Value::Object(map)) = stores {
        for (name, spec) in map.iter() {
            let Some(spec_obj) = spec.as_object() else { continue };
            let load = spec_obj.get("load").and_then(|v| v.as_str()).unwrap_or("");
            let value = if !load.trim().is_empty() {
                serde_json::json!({ "loading": true, "data": null, "error": null })
            } else {
                spec_obj.get("value").cloned().unwrap_or(Value::Null)
            };
            scope_insert_or_replace(&mut out, name, value);
        }
    }
    if let Some(Value::Object(map)) = state {
        for (k, v) in map.iter() {
            scope_insert_or_replace(&mut out, k, v.clone());
        }
    }
    out
}

/// The reactivity runtime slot substitution (`wrapHtml`'s
/// `reactivityScript`): empty when the page carries no reactivity at all,
/// otherwise the runtime body with the stores/state/contract JSON blobs
/// spliced in at the TS interpolation points.
fn compose_reactivity(inputs: &ReactivityInputs) -> String {
    let store_keys = inputs
        .stores
        .and_then(|v| v.as_object())
        .map(|m| m.len())
        .unwrap_or(0);
    let state_keys = inputs
        .state
        .and_then(|v| v.as_object())
        .map(|m| m.len())
        .unwrap_or(0);
    let has_reactivity = inputs.enable || store_keys > 0 || state_keys > 0;
    if !has_reactivity {
        return String::new();
    }
    let stores_blob = safe_json_str(&initial_store_values(inputs.stores));
    let state_blob = safe_json_for_script(inputs.state);
    let contract_blob = safe_json_for_script(inputs.contract);
    let loads_blob = safe_json_str(&initial_store_loads(inputs.stores));
    let runtime_loads_blob = safe_json_for_script(inputs.loads);
    REACTIVITY_RUNTIME_BODY
        .replace(
            "${safeJsonForScript(initialStoreValues(options.stores))}",
            &stores_blob,
        )
        .replace(
            "${safeJsonForScript(options.state || {})}",
            &state_blob,
        )
        .replace(
            "${safeJsonForScript(options.contract ?? null)}",
            &contract_blob,
        )
        .replace(
            "${canonicalEmbeddedFnSource(validateNovaValue)}",
            crate::generated_runtime::NOVA_VALIDATE_FN_SOURCE,
        )
        .replace("${DiagnosticCodes.RUN_CONTRACT_VIOLATION}", "NOVA-RUN-6003")
        .replace("${DiagnosticCodes.RUN_WRITE_QUEUED}", "NOVA-RUN-6004")
        .replace(
            "${safeJsonForScript(options.realtime ?? null)}",
            &safe_json_for_script(inputs.realtime_opt()),
        )
        .replace(
            "${safeJsonForScript(initialStoreLoads(options.stores))}",
            &loads_blob,
        )
        .replace(
            "${safeJsonForScript(options.loads || {})}",
            &runtime_loads_blob,
        )
}

impl<'a> ReactivityInputs<'a> {
    fn realtime_opt(&self) -> Option<&'a Value> {
        self.realtime
    }
}

/// The complete `wrapHtml` document shell (`compileToHtml` at web-engine
/// index.ts 6574), with the standalone dev-server inputs: no manifest theme
/// tokens (dark palette defaults), no scripts/gradient/fonts/motion/replay,
/// `actionDispatcher` + the module runtimes always on, live reload and the
/// studio bridge toggleable, islands/dialog gated on body markers, and the
/// responsive stylesheet from the render's registry.
pub fn compose_document(
    title: &str,
    body_html: &str,
    enable_live_reload: bool,
    enable_studio_bridge: bool,
    registry: &ResponsiveRegistry,
    reactivity: &ReactivityInputs,
) -> String {
    let theme_mode = "dark";
    let light = default_palette("light");
    let dark = default_palette("dark");
    let effective = &dark;
    let bg_body = &effective.background_color;
    let text_body = &effective.text_color;
    let bg_container = &effective.surface_color;
    let border_container = format!("border: 1px solid {};", effective.border_color);
    let primary_color = &effective.primary_color;
    let border_radius = "12px";
    let btn_text = &effective.on_primary_color;
    let font_stack = "-apple-system, BlinkMacSystemFont, \"Segoe UI\", Roboto, Helvetica, Arial, sans-serif";
    let responsive_css = registry.build_css();
    let responsive_css_block = if responsive_css.is_empty() {
        String::new()
    } else {
        format!("\n    /* Nova Responsive Breakpoint Styles */\n    {}\n", responsive_css)
    };
    let dialog = if body_html.contains("data-nova-component=\"dialog\"") {
        DIALOG_RUNTIME_SCRIPT
    } else {
        ""
    };
    let islands = if body_html.contains("data-nova-widget-src") {
        ISLANDS_RUNTIME_SCRIPT
    } else {
        ""
    };
    let live_reload = if enable_live_reload { LIVE_RELOAD_SCRIPT } else { "" };
    let studio_bridge = if enable_studio_bridge { STUDIO_BRIDGE_SCRIPT } else { "" };

    let mut doc = String::with_capacity(
        body_html.len() + 4096 * 2
            + DIALOG_RUNTIME_SCRIPT.len()
            + LIVE_RELOAD_SCRIPT.len()
            + STUDIO_BRIDGE_SCRIPT.len(),
    );
    doc.push_str("<!DOCTYPE html>\n");
    doc.push_str("<html lang=\"en\" data-nova-theme=\"");
    doc.push_str(theme_mode);
    doc.push_str("\">\n<head>\n");
    doc.push_str("  <meta charset=\"UTF-8\">\n");
    doc.push_str("  <meta name=\"viewport\" content=\"width=device-width, initial-scale=1.0\">\n");
    doc.push_str("  <meta name=\"color-scheme\" content=\"dark light\">\n");
    doc.push_str("  <title>");
    doc.push_str(title);
    doc.push_str("</title>\n");
    doc.push_str("  <script id=\"__nova_theme_boot\">\n");
    doc.push_str("try {\n");
    doc.push_str("  var savedTheme = localStorage.getItem('nova:theme');\n");
    doc.push_str("  if (savedTheme === 'light' || savedTheme === 'dark' || savedTheme === 'system') {\n");
    doc.push_str("    document.documentElement.setAttribute('data-nova-theme', savedTheme);\n");
    doc.push_str("  }\n");
    doc.push_str("} catch (e) {}\n");
    doc.push_str("  </script>\n");
    doc.push_str("  <style>\n");
    doc.push_str("        :root {\n");
    doc.push_str(&palette_declarations(effective));
    doc.push_str("      --nova-radius: ");
    doc.push_str(border_radius);
    doc.push_str(";\n");
    doc.push_str("      --nova-font: ");
    doc.push_str(font_stack);
    doc.push_str(";\n");
    doc.push_str("      --nova-gradient: none;\n");
    doc.push_str("    }\n\n");
    doc.push_str("    :root[data-nova-theme=\"light\"] {\n");
    doc.push_str(&palette_declarations(&light));
    doc.push_str("    }\n\n");
    doc.push_str("    :root[data-nova-theme=\"dark\"] {\n");
    doc.push_str(&palette_declarations(&dark));
    doc.push_str("    }\n\n");
    doc.push_str("    :root[data-nova-theme=\"system\"] {\n");
    doc.push_str(&palette_declarations(&light));
    doc.push_str("    }\n\n");
    doc.push_str("    @media (prefers-color-scheme: dark) {\n");
    doc.push_str("      :root[data-nova-theme=\"system\"] {\n");
    doc.push_str(&palette_declarations(&dark));
    doc.push_str("      }\n");
    doc.push_str("    }\n\n");
        doc.push_str("    /* Default Nova Engine Canvas CSS */\n");
    doc.push_str("    * { box-sizing: border-box; margin: 0; padding: 0; }\n");
    doc.push_str(&format!(
        "    body {{ font-family: var(--nova-font, -apple-system, BlinkMacSystemFont, \"Segoe UI\", Roboto, Helvetica, Arial, sans-serif); background: {}; color: {}; padding: 2rem; min-height: 100vh; background: var(--nova-bg); color: var(--nova-text); }}\n",
        bg_body, text_body
    ));
    doc.push_str(&format!(
        "    .app-container {{ max-width: 800px; margin: 0 auto; background: {}; {} border-radius: var(--nova-radius); padding: 2rem; box-shadow: 0 4px 6px -1px rgb(0 0 0 / 0.1); backdrop-filter: blur(12px); background: var(--nova-surface); border-color: var(--nova-border); }}\n",
        bg_container, border_container
    ));
    doc.push_str(&format!(
        "    .hero-title {{ font-size: 2rem; font-weight: bold; margin-bottom: 1rem; color: {}; color: var(--nova-primary); }}\n",
        primary_color
    ));
    doc.push_str(&format!(
        "    .primary-btn {{ background: {}; color: {}; border: none; padding: 0.75rem 1.5rem; border-radius: var(--nova-radius); font-weight: 600; cursor: pointer; transition: background 0.2s, transform 0.15s; background: var(--nova-primary); color: var(--nova-on-primary); }}\n",
        primary_color, btn_text
    ));
    doc.push_str("    .primary-btn:hover { opacity: 0.9; transform: translateY(-1px); }\n\n");
    doc.push_str("    /* Low-GPU Optimization Rules */\n");
    doc.push_str("    body.nova-paused *, body.nova-paused *::before, body.nova-paused *::after {\n");
    doc.push_str("      animation-play-state: paused !important;\n");
    doc.push_str("      transition: none !important;\n");
    doc.push_str("    }\n");
    doc.push('\n');
    doc.push_str(&responsive_css_block);
    doc.push_str("\n    /* The Nova component kit */\n");
    doc.push_str("    .nova-card { background: var(--nova-surface, #ffffff); border: 1px solid var(--nova-border, #e2e8f0); border-radius: calc(var(--nova-radius) * 1.5); padding: 1.25rem; box-shadow: 0 1px 2px rgb(0 0 0 / 0.05); }\n");
    doc.push_str("    .nova-card-header { margin-bottom: .75rem; }\n");
    doc.push_str("    .nova-card-title { font-size: 1.05rem; font-weight: 650; color: var(--nova-text); }\n");
    doc.push_str("    .nova-card-subtitle { font-size: .875rem; color: var(--nova-muted, #64748b); margin-top: .2rem; }\n");
    doc.push_str("    .nova-card-body { font-size: .95rem; line-height: 1.55; }\n");
    doc.push_str("    .nova-card-footer { margin-top: 1rem; padding-top: .75rem; border-top: 1px solid var(--nova-border, #e2e8f0); font-size: .875rem; }\n");
    doc.push_str("    .nova-field { display: flex; flex-direction: column; gap: .35rem; margin-bottom: 1rem; }\n");
    doc.push_str("    .nova-field-label { font-size: .8rem; font-weight: 600; color: var(--nova-text); }\n");
    doc.push_str("    .nova-field-control input, .nova-field-control select, .nova-field-control textarea { width: 100%; padding: .5rem .65rem; border: 1px solid var(--nova-border, #cbd5e1); border-radius: var(--nova-radius); background: var(--nova-surface, #ffffff); color: var(--nova-text); font: inherit; }\n");
    doc.push_str("    .nova-field-control input:focus, .nova-field-control select:focus, .nova-field-control textarea:focus { outline: 2px solid var(--nova-primary); outline-offset: 1px; }\n");
    doc.push_str("    .nova-field-help { font-size: .78rem; color: var(--nova-muted, #64748b); }\n");
    doc.push_str("    .nova-field-error { font-size: .78rem; color: #dc2626; }\n");
    doc.push_str("    [data-nova-invalid=\"true\"] { border-color: #dc2626 !important; }\n");
    doc.push_str("    .nova-stat { display: flex; flex-direction: column; gap: .25rem; padding: 1rem 1.15rem; border: 1px solid var(--nova-border, #e2e8f0); border-radius: calc(var(--nova-radius) * 1.25); background: var(--nova-surface, #ffffff); }\n");
    doc.push_str("    .nova-stat-label { font-size: .72rem; text-transform: uppercase; letter-spacing: .05em; color: var(--nova-muted, #64748b); }\n");
    doc.push_str("    .nova-stat-value { font-size: 1.6rem; font-weight: 700; line-height: 1.1; color: var(--nova-text); }\n");
    doc.push_str("    .nova-stat-delta { font-size: .8rem; font-weight: 600; color: var(--nova-muted, #64748b); }\n");
    doc.push_str("    .nova-stat-delta--up { color: #16a34a; }\n");
    doc.push_str("    .nova-stat-delta--down { color: #dc2626; }\n");
    doc.push_str("    .nova-dialog { position: fixed; inset: 0; z-index: 1000; display: flex; align-items: center; justify-content: center; }\n");
    doc.push_str("    .nova-dialog[hidden] { display: none; }\n");
    doc.push_str("    .nova-dialog-backdrop { position: absolute; inset: 0; background: rgba(2, 6, 23, 0.6); }\n");
    doc.push_str("    .nova-dialog-panel { position: relative; z-index: 1; width: min(560px, 92vw); max-height: 86vh; overflow: auto; background: var(--nova-surface, #ffffff); color: var(--nova-text); border-radius: calc(var(--nova-radius) * 1.5); box-shadow: 0 24px 64px rgba(0, 0, 0, 0.45); }\n");
    doc.push_str("    .nova-dialog-header { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 1rem 1.25rem; border-bottom: 1px solid var(--nova-border, #e2e8f0); }\n");
    doc.push_str("    .nova-dialog-title { font-size: 1.05rem; font-weight: 650; }\n");
    doc.push_str("    .nova-dialog-close { background: transparent; border: none; color: var(--nova-muted, #64748b); font-size: 1.35rem; line-height: 1; cursor: pointer; padding: 0 4px; }\n");
    doc.push_str("    .nova-dialog-close:hover { color: var(--nova-text); }\n");
    doc.push_str("    .nova-dialog-body { padding: 1.25rem; font-size: 0.95rem; line-height: 1.55; }\n");
    doc.push_str("    .nova-icon { display: inline-block; vertical-align: middle; flex: none; }\n");
    doc.push_str("    .nova-icon--unknown { color: #dc2626; }\n");
    doc.push_str("    .nova-badge { display: inline-flex; align-items: center; gap: .3rem; padding: .15rem .5rem; border-radius: 999px; font-size: .75rem; font-weight: 600; background: #e2e8f0; color: #334155; }\n");
    doc.push_str("    .nova-badge--success { background: #dcfce7; color: #166534; }\n");
    doc.push_str("    .nova-badge--warning { background: #fef3c7; color: #92400e; }\n");
    doc.push_str("    .nova-badge--danger { background: #fee2e2; color: #991b1b; }\n");
    doc.push_str("    .nova-badge--info { background: #dbeafe; color: #1e40af; }\n");
    doc.push_str("    .nova-widget { min-height: 1.5rem; }\n");
    doc.push_str("  </style>\n");
    doc.push_str("</head>\n");
    doc.push_str("<body>\n");
    doc.push_str("  ");
    doc.push_str(body_html);
    doc.push('\n');
    doc.push_str("  ");
    doc.push_str(&compose_reactivity(reactivity));
    doc.push('\n');
    doc.push_str("  ");
    doc.push_str(ACTION_DISPATCHER_SCRIPT);
    doc.push('\n');
    doc.push_str("  ");
    doc.push_str(islands);
    doc.push('\n');
    doc.push_str("  ");
    doc.push_str(studio_bridge);
    doc.push('\n');
    doc.push_str("  \n");
    doc.push_str("  ");
    doc.push_str(MEDIA_RUNTIME_SCRIPT);
    doc.push('\n');
    doc.push_str("  ");
    doc.push_str(dialog);
    doc.push('\n');
    doc.push_str("  ");
    doc.push_str(live_reload);
    doc.push('\n');
    doc.push_str("  ");
    doc.push_str(FLAG_RUNTIME_SCRIPT);
    doc.push('\n');
    doc.push_str("  ");
    doc.push_str(ANALYTICS_RUNTIME_SCRIPT);
    doc.push('\n');
    doc.push_str("  \n");
    doc.push_str("  ");
    doc.push_str(REPLAY_RUNTIME_SCRIPT);
    doc.push('\n');
    doc.push_str("  ");
    doc.push_str(AUTH_RUNTIME_SCRIPT);
    doc.push('\n');
    doc.push_str("</body>\n");
    doc.push_str("</html>");
    doc
}

/// The TS diagnostics page, byte-for-byte (`renderDiagnosticPage` fallback in
/// the preview request handler).
pub fn compose_diagnostics_page(messages: &[String]) -> String {
    let error_list = messages
        .iter()
        .map(|m| format!("<li>{}</li>", escape_page_text(m)))
        .collect::<Vec<_>>()
        .join("\n");
    format!(
        "<!DOCTYPE html>\n<html lang=\"en\">\n<head>\n  <meta charset=\"UTF-8\">\n  <title>Nova Build Diagnostics</title>\n  <style>\n    body {{ font-family: -apple-system, sans-serif; background: #0f172a; color: #f8fafc; padding: 2rem; }}\n    .card {{ max-width: 650px; margin: 2rem auto; background: #1e293b; padding: 1.5rem; border-radius: 8px; border-left: 4px solid #ef4444; }}\n    h1 {{ font-size: 1.25rem; color: #f87171; margin-bottom: 1rem; }}\n    ul {{ margin-left: 1.5rem; }}\n    li {{ margin-bottom: 0.5rem; font-size: 0.95rem; }}\n  </style>\n</head>\n<body>\n  <div class=\"card\">\n    <h1>Nova Build Diagnostics (Compilation Blocked)</h1>\n    <ul>{}</ul>\n  </div>\n</body>\n</html>",
        if messages.is_empty() {
            "<li>Invalid syntax or missing root element</li>".to_string()
        } else {
            error_list
        }
    )
}

struct ParsedRequest {
    method: String,
    path: String,
    query: Option<String>,
    capability: Option<String>,
    body: Vec<u8>,
}

/// Read one HTTP/1.1 request (headers + Content-Length body; the connection
/// closes after the response, so keep-alive is out of the slice-1 surface).
async fn read_request(socket: &mut TcpStream) -> Option<ParsedRequest> {
    let mut buf: Vec<u8> = Vec::with_capacity(1024);
    let mut chunk = [0u8; 4096];
    loop {
        let head_end = find_headers_end(&buf);
        if let Some((headers_end, content_length)) = head_end {
            while buf.len() < headers_end + content_length {
                let n = socket.read(&mut chunk).await.ok()?;
                if n == 0 {
                    return None;
                }
                buf.extend_from_slice(&chunk[..n]);
            }
            let head = String::from_utf8_lossy(&buf[..headers_end]).to_string();
            let mut lines = head.split("\r\n");
            let request_line = lines.next()?;
            let mut parts = request_line.split(' ');
            let method = parts.next()?.to_string();
            let full_path = parts.next()?.to_string();
            let (path, query) = match full_path.split_once('?') {
                Some((p, q)) => (p.to_string(), Some(q.to_string())),
                None => (full_path.clone(), None),
            };
            let body = buf[headers_end..].to_vec();
            return Some(ParsedRequest {
                method,
                path,
                query,
                capability: capability_header(&head),
                body,
            });
        }
        let n = socket.read(&mut chunk).await.ok()?;
        if n == 0 {
            return None;
        }
        buf.extend_from_slice(&chunk[..n]);
    }
}

fn find_headers_end(buf: &[u8]) -> Option<(usize, usize)> {
    let idx = buf.windows(4).position(|w| w == b"\r\n\r\n")?;
    let headers_end = idx + 4;
    let head = String::from_utf8_lossy(&buf[..idx]);
    let content_length = head
        .split("\r\n")
        .skip(1)
        .filter_map(|line| line.split_once(':'))
        .find(|(k, _)| k.eq_ignore_ascii_case("content-length"))
        .and_then(|(_, v)| v.trim().parse::<usize>().ok())
        .unwrap_or(0);
    Some((headers_end, content_length))
}

async fn write_response(socket: &mut TcpStream, status: &str, headers: &[(&str, &str)], body: &[u8]) {
    let mut head = format!("HTTP/1.1 {}\r\nContent-Length: {}\r\nConnection: close\r\n", status, body.len());
    for (k, v) in headers {
        head.push_str(k);
        head.push_str(": ");
        head.push_str(v);
        head.push_str("\r\n");
    }
    head.push_str("\r\n");
    let _ = socket.write_all(head.as_bytes()).await;
    let _ = socket.write_all(body).await;
    let _ = socket.flush().await;
}

fn json_headers() -> Vec<(&'static str, &'static str)> {
    let mut headers = vec![("Content-Type", "application/json; charset=utf-8")];
    headers.extend(api_cors_headers());
    headers
}

fn preview_headers(status_label: &'static str) -> Vec<(&'static str, &'static str)> {
    vec![
        ("Content-Type", "text/html; charset=utf-8"),
        ("X-Nova-Status", status_label),
        ("Content-Security-Policy", PREVIEW_CSP),
        ("X-Content-Type-Options", "nosniff"),
        ("Referrer-Policy", "same-origin"),
    ]
}

/// The request router (the TS request handler's standalone-entry slice).
async fn handle_request(state: Arc<DevServerState>, socket: &mut TcpStream) {
    let head_raw = read_request(socket).await;
    let Some(req) = head_raw else { return };
    state.request_count.fetch_add(1, Ordering::Relaxed);
    let decoded_path = percent_decode(&req.path);

    // CORS preflight for the Studio API (`API_CORS_HEADERS`, 204).
    if req.method == "OPTIONS" && decoded_path.starts_with("/__nova_api/") {
        write_response(socket, "204 No Content", &api_cors_headers(), b"").await;
        return;
    }

    // Studio API reads gate only with the TS `gateReads` opt-in.
    if decoded_path.starts_with("/__nova_api/")
        && req.method != "OPTIONS"
        && state.capability_gating
        && state.capability_gate_reads
        && maybe_respond_capability(&state, socket, &req).await
    {
        return;
    }

    if req.method == "GET" && decoded_path == "/__nova_live" {
        serve_sse(state, socket).await;
        return;
    }

    if req.method == "GET"
        && (decoded_path == "/__nova_api/status" || decoded_path == "/__nova_status")
    {
        let version = state.version.load(Ordering::Relaxed);
        let requests = state.request_count.load(Ordering::Relaxed);
        let uptime = state.started_at.elapsed().as_secs();
        write_response(
            socket,
            "200 OK",
            &json_headers(),
            format!(
                "{{\"version\":{},\"requestsServed\":{},\"uptimeSec\":{},\"mode\":\"native-kernel-slice-1\"}}",
                version, requests, uptime
            )
            .as_bytes(),
        )
        .await;
        return;
    }

    // The Studio shell page (`/__nova_studio`, `/studio`).
    if req.method == "GET" && STUDIO_PATHS.contains(&decoded_path.as_str()) {
        let gated = compose_studio_page(&state);
        write_response(socket, "200 OK", &studio_headers(), gated.as_bytes()).await;
        return;
    }

    // Studio API: the source endpoint (the In-Studio editor flow).
    if req.method == "GET" && decoded_path == "/__nova_api/source" {
        api_source_get(&state, socket, req.query.as_deref()).await;
        return;
    }
    if req.method == "POST" && decoded_path == "/__nova_api/source" {
        if maybe_respond_capability(&state, socket, &req).await {
            return;
        }
        api_source_post(state.clone(), socket, &req.body).await;
        return;
    }

    // Studio API: the routes endpoint (the page-route table).
    if req.method == "GET" && decoded_path == "/__nova_api/routes" {
        api_routes_get(&state, socket).await;
        return;
    }
    if req.method == "POST" && decoded_path == "/__nova_api/routes" {
        if maybe_respond_capability(&state, socket, &req).await {
            return;
        }
        api_routes_post(state.clone(), socket, &req.body).await;
        return;
    }

    // Studio API: the manifest settings theme write (theme/preset/tokens/fonts).
    if req.method == "GET" && decoded_path == "/__nova_api/project" {
        api_project_get(state.clone(), socket).await;
        return;
    }
    if req.method == "GET" && decoded_path == "/__nova_api/state" {
        api_state_get(state.clone(), socket).await;
        return;
    }
    if req.method == "POST" && decoded_path == "/__nova_api/state" {
        api_state_post(state.clone(), socket, &req.body).await;
        return;
    }
    if req.method == "GET" && decoded_path == "/__nova_api/motion" {
        api_motion_get(state.clone(), socket).await;
        return;
    }
    if req.method == "POST" && decoded_path == "/__nova_api/motion" {
        if maybe_respond_capability(&state, socket, &req).await {
            return;
        }
        api_motion_post(state.clone(), socket, &req.body).await;
        return;
    }
    if req.method == "GET" && decoded_path == "/__nova_api/fonts" {
        api_fonts_get(state.clone(), socket).await;
        return;
    }
    if req.method == "POST" && decoded_path == "/__nova_api/fonts/add" {
        if maybe_respond_capability(&state, socket, &req).await {
            return;
        }
        api_fonts_add(state.clone(), socket, &req.body).await;
        return;
    }
    if req.method == "GET" && decoded_path == "/__nova_api/snippets" {
        api_snippets_get(state.clone(), socket).await;
        return;
    }
    if req.method == "POST" && decoded_path == "/__nova_api/snippet" {
        api_snippet_post(state.clone(), socket, &req.body).await;
        return;
    }
    if req.method == "GET" && decoded_path == "/__nova_api/assets" {
        api_assets_get(state.clone(), socket).await;
        return;
    }
    if req.method == "POST" && decoded_path == "/__nova_api/assets/import" {
        if maybe_respond_capability(&state, socket, &req).await {
            return;
        }
        api_assets_import(state.clone(), socket, &req.body).await;
        return;
    }
    if req.method == "POST" && decoded_path == "/__nova_api/assets/remove" {
        if maybe_respond_capability(&state, socket, &req).await {
            return;
        }
        api_assets_remove(state.clone(), socket, &req.body).await;
        return;
    }
    if req.method == "GET" && decoded_path == "/__nova_api/media" {
        api_media_get(state.clone(), socket).await;
        return;
    }
    if req.method == "POST" && decoded_path == "/__nova_api/media/upload" {
        if maybe_respond_capability(&state, socket, &req).await {
            return;
        }
        api_media_upload(state.clone(), socket, &req.body).await;
        return;
    }
    if req.method == "GET" && decoded_path == "/__nova_api/metrics" {
        api_metrics_get(state.clone(), socket).await;
        return;
    }
    if req.method == "GET" && decoded_path == "/__nova_api/plugins" {
        api_plugins_get(state.clone(), socket).await;
        return;
    }
    if req.method == "GET" && decoded_path == "/__nova_api/plugin/hot-reload" {
        api_plugin_hot_reload_sse(state.clone(), socket).await;
        return;
    }
    if req.method == "POST" && decoded_path == "/__nova_api/plugin/call" {
        api_plugin_call_unsupported(state.clone(), socket).await;
        return;
    }

    // Studio API: Production Static Export (NOT capability-gated, like TS).
    if req.method == "POST" && decoded_path == "/__nova_api/export" {
        api_export(state.clone(), socket, &req.body).await;
        return;
    }
    if req.method == "POST" && decoded_path == "/__nova_api/theme" {
        if maybe_respond_capability(&state, socket, &req).await {
            return;
        }
        api_theme_post(state.clone(), socket, &req.body).await;
        return;
    }

    // Studio API: document operations (the visual edits, undo and redo).
    if req.method == "POST" && decoded_path == "/__nova_api/operation" {
        if maybe_respond_capability(&state, socket, &req).await {
            return;
        }
        api_operation_post(state.clone(), socket, &req.body).await;
        return;
    }
    if req.method == "POST" && decoded_path == "/__nova_api/undo" {
        if maybe_respond_capability(&state, socket, &req).await {
            return;
        }
        api_undo_post(state.clone(), socket).await;
        return;
    }
    if req.method == "POST" && decoded_path == "/__nova_api/redo" {
        if maybe_respond_capability(&state, socket, &req).await {
            return;
        }
        api_redo_post(state.clone(), socket).await;
        return;
    }

    if req.method == "POST" && decoded_path == "/__nova_api/reload" {
        if maybe_respond_capability(&state, socket, &req).await {
            return;
        }
        apply_reload(state, socket, &req.body).await;
        return;
    }

    // Slice 3: the Studio analysis endpoint (kernel diagnostics over one document).
    if req.method == "POST" && decoded_path == "/__nova_api/analyze" {
        if maybe_respond_capability(&state, socket, &req).await {
            return;
        }
        apply_analyze(state, socket, &req.body).await;
        return;
    }

    if decoded_path.starts_with("/assets/") {
        serve_asset(state, socket, decoded_path.trim_start_matches("/assets/")).await;
        return;
    }

    if decoded_path.starts_with("/__nova_api/") {
        write_response(
            socket,
            "404 Not Found",
            &json_headers(),
            format!(
                "{{\"success\":false,\"error\":\"API endpoint '{}' not found.\"}}",
                decoded_path
            )
            .as_bytes(),
        )
        .await;
        return;
    }

    if req.method == "GET" {
        serve_page(state, socket, &decoded_path).await;
        return;
    }

    write_response(
        socket,
        "404 Not Found",
        &[("Content-Type", "text/plain; charset=utf-8")],
        b"Entry file not found.",
    )
    .await;
}

/// The preview (slice 1 + 3): a manifest route renders its `.nv` file fresh
/// from disk, otherwise the standalone-entry semantics apply (entry source,
/// the reload API's current state). Fresh -> `fresh`; render failure -> the
/// last good preview `stale-preview`; nothing cached -> the diagnostics page.
async fn serve_page(state: Arc<DevServerState>, socket: &mut TcpStream, path: &str) {
    let route_file: Option<String> = state
        .routes
        .read()
        .expect("routes lock")
        .iter()
        .find(|(key, _)| key == path)
        .map(|(_, file)| file.clone());
    let result: Result<String, ()> = match route_file {
        Some(file) => render_route_file(&file, &state),
        None => render_entry(&state),
    };
    match result {
        Ok(html) => {
            {
                let mut good = state.last_good.lock().expect("last_good lock");
                *good = Some(html.clone());
            }
            write_response(&mut *socket, "200 OK", &preview_headers("fresh"), html.as_bytes()).await;
        }
        Err(()) => {
            let last_good = state.last_good.lock().expect("last_good lock").clone();
            if let Some(stale) = last_good {
                write_response(
                    &mut *socket,
                    "200 OK",
                    &preview_headers("stale-preview"),
                    stale.as_bytes(),
                )
                .await;
            } else {
                write_response(
                    &mut *socket,
                    "200 OK",
                    &preview_headers("error"),
                    compose_diagnostics_page(&["Invalid syntax or missing root element".to_string()])
                        .as_bytes(),
                )
                .await;
            }
        }
    }
}

/// The SSE live-reload channel (`/__nova_live`): `data: connected`, then a
/// `data: reload` line per broadcast. The client drops out when the socket
/// write fails or the peer disconnects.
async fn serve_sse(state: Arc<DevServerState>, socket: &mut TcpStream) {
    let mut rx = state.reload_tx.subscribe();
    let head = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-cache\r\nConnection: keep-alive\r\n\r\n";
    if socket.write_all(head.as_bytes()).await.is_err() {
        return;
    }
    if socket.write_all(b"data: connected\n\n").await.is_err() {
        return;
    }
    loop {
        match rx.recv().await {
            Ok(_) => {
                if socket.write_all(b"data: reload\n\n").await.is_err() {
                    return;
                }
            }
            Err(broadcast::error::RecvError::Lagged(_)) => continue,
            Err(broadcast::error::RecvError::Closed) => return,
        }
    }
}

/// `POST /__nova_api/reload` with the new `.nv` source as the UTF-8 body: try
/// the render first (the TS notifyUpdate reload only propagates when the
/// pipeline produced a page); on success the state updates, the version
/// bumps and all SSE clients get a reload event.
async fn apply_reload(state: Arc<DevServerState>, socket: &mut TcpStream, body: &[u8]) {
    let new_source = String::from_utf8_lossy(body).to_string();
    let reactivity = reactivity_inputs(&state);
    let candidate = {
        html_body_for_document(&new_source, &document_render_scope(state.stores.as_ref(), state.state.as_ref()), None, true).map(
            |(body_html, registry)| compose_document(&escape_page_text(&state.title), &body_html, true, true, &registry, &reactivity),
        )
    };
    match candidate {
        Ok(full_doc) => {
            {
                let mut source = state.source.write().expect("source lock");
                *source = new_source;
            }
            state.version.fetch_add(1, Ordering::Relaxed);
            {
                let mut good = state.last_good.lock().expect("last_good lock");
                *good = Some(full_doc);
            }
            let _ = state.reload_tx.send("reload");
            let version = state.version.load(Ordering::Relaxed);
            write_response(
                &mut *socket,
                "200 OK",
                &json_headers(),
                format!("{{\"success\":true,\"version\":{}}}", version).as_bytes(),
            )
            .await;
        }
        Err(_) => {
            write_response(
                &mut *socket,
                "400 Bad Request",
                &json_headers(),
                b"{\"success\":false,\"error\":\"The new source does not render.\"}",
            )
            .await;
        }
    }
}

/// Percent-decode like the TS decodeURIComponent (the segment-safe fallback:
/// malformed escapes keep the raw bytes).
fn percent_decode(path: &str) -> String {
    let bytes = path.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hex = &path[i + 1..i + 3];
            if let Ok(v) = u8::from_str_radix(hex, 16) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).to_string()
}

/// Bind and serve (the TS `DevServer.start`): bind, spawn the accept loop as
/// a background task, return the bound port (port 0 asks the OS, like the TS
/// server) so the caller stays on its own lifecycle (the CLI prints it and
/// the tests continue).
pub async fn nova_serve(state: Arc<DevServerState>, port: u16) -> std::io::Result<u16> {
    let listener = TcpListener::bind(("127.0.0.1", port)).await?;
    let bound = listener.local_addr()?.port();
    tokio::spawn(async move {
        loop {
            let (socket, _peer) = match listener.accept().await {
                Ok(pair) => pair,
                Err(_) => continue,
            };
            let state = state.clone();
            tokio::spawn(async move {
                let mut socket = socket;
                handle_request(state, &mut socket).await;
                let _ = socket.shutdown().await;
            });
        }
    });
    Ok(bound)
}

/// A route renders its `.nv` file fresh from disk, like the TS route flow.
fn render_route_file(file: &str, state: &DevServerState) -> Result<String, ()> {
    let source = std::fs::read_to_string(file).map_err(|_| ())?;
    let scope = document_render_scope(state.stores.as_ref(), state.state.as_ref());
    let (body, registry) = html_body_for_document(&source, &scope, None, true).map_err(|_| ())?;
    let reactivity = reactivity_inputs(state);
    Ok(compose_document(&escape_page_text(&state.title), &body, true, true, &registry, &reactivity))
}

/// `/assets/**` (slice 3, the AST-01 asset serving): one file under
/// `<project>/assets`, content-type by extension, the path must stay inside
/// the asset root (no traversal), directories 404. Without a project
/// directory the refuser stays 404 like the TS "Not found".
async fn serve_asset(state: Arc<DevServerState>, socket: &mut TcpStream, rel: &str) {
    let Some(project_dir) = state.project_dir.as_ref() else {
        write_response(
            socket,
            "404 Not Found",
            &[("Content-Type", "text/plain; charset=utf-8")],
            b"Not found",
        )
        .await;
        return;
    };
    // Rust canonicalize + prefix check; hidden NULs or back+-step escape -> 403.
    let target = project_dir.join("assets").join(rel);
    let canonical = match target.canonicalize() {
        Ok(path) => path,
        Err(_) => {
            write_response(
                socket,
                "404 Not Found",
                &[("Content-Type", "text/plain; charset=utf-8")],
                b"Not found",
            )
            .await;
            return;
        }
    };
    let asset_root = project_dir.join("assets").canonicalize().unwrap_or_else(|_| project_dir.join("assets"));
    if !(canonical.starts_with(&asset_root)
        && canonical.is_file())
    {
        write_response(
            socket,
            "403 Forbidden",
            &[("Content-Type", "text/plain; charset=utf-8")],
            b"Forbidden",
        )
        .await;
        return;
    }
    let content_type = asset_content_type(&canonical).to_string();
    match std::fs::read(&canonical) {
        Ok(bytes) => {
            write_response(
                socket,
                "200 OK",
                &[("Content-Type", content_type.as_str())],
                &bytes,
            )
            .await;
        }
        Err(_) => {
            write_response(
                socket,
                "404 Not Found",
                &[("Content-Type", "text/plain; charset=utf-8")],
                b"Not found",
            )
            .await;
        }
    }
}

fn asset_content_type(path: &Path) -> &'static str {
    match path.extension().and_then(|e| e.to_str()).map(|e| e.to_ascii_lowercase()) {
        Some(e) => match e.as_str() {
            "png" => "image/png",
            "jpg" | "jpeg" => "image/jpeg",
            "webp" => "image/webp",
            "avif" => "image/avif",
            "gif" => "image/gif",
            "svg" => "image/svg+xml",
            "css" => "text/css; charset=utf-8",
            "js" | "mjs" => "text/javascript; charset=utf-8",
            "woff2" => "font/woff2",
            "woff" => "font/woff",
            "ttf" => "font/ttf",
            "otf" => "font/otf",
            "glb" | "gltf" => "model/gltf-binary",
            "mp4" => "video/mp4",
            "webm" => "video/webm",
            "json" => "application/json; charset=utf-8",
            "pdf" => "application/pdf",
            "txt" => "text/plain; charset=utf-8",
            _ => "application/octet-stream",
        },
        None => "application/octet-stream",
    }
}

/// `/__nova_api/analyze` (slice 3): the Studio analysis endpoint. The body is
/// `{text, uri}`; a missing/malformed body is a 400 like the TS, over the
/// 2 MB cap a 413. The kernel parses the document and reports its
/// diagnostics (code + range mapped into the TS shape, severity `error` â€”
/// the kernel's diagnostics carry no severity yet, documented divergence),
/// plus the component name and the parse time.
async fn apply_analyze(_state: Arc<DevServerState>, socket: &mut TcpStream, body: &[u8]) {
    let parsed_body: Value = match serde_json::from_slice(body) {
        Ok(value) => value,
        Err(_) => {
            write_response(
                socket,
                "400 Bad Request",
                &json_headers(),
                b"{\"success\":false,\"error\":\"Malformed JSON body\"}",
            )
            .await;
            return;
        }
    };
    let text = parsed_body
        .get("text")
        .and_then(|value| value.as_str())
        .map(|value| value.to_string());
    match text {
        None => {
            write_response(
                socket,
                "400 Bad Request",
                &json_headers(),
                b"{\"success\":false,\"error\":\"'text' must be a string\"}",
            )
            .await;
        }
        Some(text) if text.len() > 2_000_000 => {
            write_response(
                socket,
                "413 Payload Too Large",
                &json_headers(),
                b"{\"success\":false,\"error\":\"Document too large for analysis\"}",
            )
            .await;
        }
        Some(text) => {
            let started = Instant::now();
            let result = crate::parse_source(&text);
            let parse_ms = started.elapsed().as_secs_f64() * 1000.0;
            let parse_ms = (parse_ms * 100.0).round() / 100.0;
            let diagnostics: Vec<Value> = result
                .diagnostics
                .iter()
                .map(|d| {
                    serde_json::json!({
                        "code": d.code,
                        "severity": "error",
                        "message": d.code,
                        "range": {"start": d.start, "end": d.end},
                    })
                })
                .collect();
            let payload = serde_json::json!({
                "success": true,
                "componentName": result.component_name,
                "diagnostics": diagnostics,
                "parseMs": parse_ms,
                "mode": "inline",
            });
            write_response(
                socket,
                "200 OK",
                &json_headers(),
                serde_json::to_string(&payload).expect("json").as_bytes(),
            )
            .await;
        }
    }
}

/// `/__nova_api/source` GET: the In-Studio editor load. `?component=<name>`
/// resolves `<project>/<name>.nv` then `<project>/src/<name>.nv` (the name is
/// sanitized to the TS `[A-Za-z0-9_]+` after the extension strip); otherwise
/// the entry file itself. 404 when nothing exists; the response carries the
/// source, identity and the `computeTextHash` hash.
async fn api_source_get(state: &DevServerState, socket: &mut TcpStream, query: Option<&str>) {
    let requested = query.and_then(|q| {
        q.split('&').find_map(|pair| {
            pair.split_once('=')
                .filter(|(k, _)| *k == "component")
                .map(|(_, v)| percent_decode(v))
        })
    });
    let target: Option<String> = match requested.as_deref() {
        Some(component) if state.project_dir.is_some() => {
            let clean = sanitize_component_name(component);
            clean.and_then(|name| {
                let root = state.project_dir.clone().expect("project dir");
                let cand1 = root.join(format!("{}.nv", name));
                let cand2 = root.join("src").join(format!("{}.nv", name));
                if cand1.exists() {
                    Some(cand1.to_string_lossy().to_string())
                } else if cand2.exists() {
                    Some(cand2.to_string_lossy().to_string())
                } else {
                    None
                }
            })
        }
        _ => state.entry_path.clone(),
    };

    let read = target.as_deref().and_then(|file| std::fs::read_to_string(file).ok());
    match (target.clone(), read) {
        (Some(_), Some(source)) => {
            let payload = serde_json::json!({
                "success": true,
                "source": source,
                "fileName": file_name_of(target.as_ref().expect("target")),
                "componentName": component_name_of(target.as_ref().expect("target")),
                "hash": compute_text_hash(&source),
                "version": state.version.load(Ordering::Relaxed),
            });
            write_response(
                socket,
                "200 OK",
                &json_headers(),
                serde_json::to_string(&payload).expect("json").as_bytes(),
            )
            .await;
        }
        _ => {
            write_response(
                socket,
                "404 Not Found",
                &json_headers(),
                b"{\"success\":false,\"error\":\"Source file not found.\"}",
            )
            .await;
        }
    }
}

/// The TS component-basename sanitation (`path.basename(...).replace(/\.nv$/i,
/// "")` then the `[A-Za-z0-9_]+` test): `None` outside the alphabet.
fn sanitize_component_name(component: &str) -> Option<String> {
    let base = component.rsplit(['/', '\\']).next().unwrap_or(component);
    let stripped = base
        .strip_suffix(".nv")
        .or_else(|| base.strip_suffix(".NV"))
        .map(|s| s.to_string())
        .unwrap_or_else(|| base.to_string());
    if stripped.is_empty() || !stripped.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') {
        return None;
    }
    Some(stripped)
}

fn file_name_of(path: &str) -> String {
    std::path::Path::new(path)
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| path.to_string())
}

/// The TS `path.basename(file, ".nv")` (only the exact casing is stripped;
/// `basename` keeps the rest).
fn component_name_of(path: &str) -> String {
    let name = file_name_of(path);
    name.strip_suffix(".nv").unwrap_or(&name).to_string()
}

/// `/__nova_api/source` POST: apply the editor buffer. The kernel runs the
/// sessionless path of the TS flow (no source session is recorded, so the TS
/// fresh-session semantics - last-write-wins - apply); `resolution` is
/// honoured (`mine`/`merged` write the buffer, `theirs` keeps the disk copy),
/// the candidate source must parse without errors before it may touch disk,
/// and the write persists the file and refreshes the in-memory entry when the
/// target is the entry itself.
async fn api_source_post(state: Arc<DevServerState>, socket: &mut TcpStream, body: &[u8]) {
    let parsed: Value = match serde_json::from_slice(body) {
        Ok(value) => value,
        Err(_) => {
            write_response(
                socket,
                "400 Bad Request",
                &json_headers(),
                b"{\"success\":false,\"error\":\"Malformed JSON body\"}",
            )
            .await;
            return;
        }
    };

    let source = parsed
        .get("source")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
        .unwrap_or_default();

    // Resolution semantics (SYNC-40xx): `theirs` adopts the current disk
    // content.
    let resolution = parsed.get("resolution").and_then(|v| v.as_str()).map(|s| s.to_string());
    let mut to_write = source.clone();

    // Component targeting (amate what body.component asks for; otherwise the
    // entry file itself).
    let target: Option<String> = match parsed.get("component").and_then(|v| v.as_str()) {
        Some(component) => {
            let clean = sanitize_component_name(component);
            match clean.and_then(|name| {
                state.project_dir.as_ref().and_then(|root| {
                    let cand1 = root.join(format!("{}.nv", name));
                    let cand2 = root.join("src").join(format!("{}.nv", name));
                    if cand1.exists() {
                        Some(cand1.to_string_lossy().to_string())
                    } else if cand2.exists() {
                        Some(cand2.to_string_lossy().to_string())
                    } else {
                        None
                    }
                })
            }) {
                Some(file) => Some(file),
                None => {
                    write_response(
                        socket,
                        "404 Not Found",
                        &json_headers(),
                        format!(
                            "{{\"success\":false,\"error\":{}}}",
                            serde_json::to_string(&format!("Component '{}' not found.", component)).expect("json")
                        )
                        .as_bytes(),
                    )
                    .await;
                    return;
                }
            }
        }
        None => state.entry_path.clone(),
    };

    if let Some(resolution) = resolution {
        match resolution.as_str() {
            "mine" | "merged" => {}
            "theirs" => match target.as_deref().and_then(|f| std::fs::read_to_string(f).ok()) {
                Some(disk) => to_write = disk,
                None => {
                    write_response(
                        socket,
                        "404 Not Found",
                        &json_headers(),
                        b"{\"success\":false,\"error\":\"Cannot take the disk version: the file no longer exists.\"}",
                    )
                    .await;
                    return;
                }
            },
            other => {
                write_response(
                    socket,
                    "400 Bad Request",
                    &json_headers(),
                    format!(
                        "{{\"success\":false,\"error\":{}}}",
                        serde_json::to_string(&format!(
                            "Unknown resolution '{}'. Expected 'mine', 'theirs' or 'merged'.",
                            other
                        ))
                        .expect("json")
                    )
                    .as_bytes(),
                )
                .await;
                return;
            }
        }
    }

    // In-memory parse verification before the write (the TS flow parses the
    // candidate too and refuses writes with error-severity diagnostics).
    let parse_result = crate::parse_source(&to_write);
    if !parse_result.diagnostics.is_empty() {
        let diagnostics: Vec<Value> = parse_result
            .diagnostics
            .iter()
            .map(|d| {
                serde_json::json!({
                    "code": d.code,
                    "severity": "error",
                    "message": d.code,
                    "range": {"start": d.start, "end": d.end},
                })
            })
            .collect();
        let payload = serde_json::json!({
            "success": false,
            "error": parse_result.diagnostics[0].code,
            "diagnostics": diagnostics,
        });
        write_response(
            socket,
            "200 OK",
            &json_headers(),
            serde_json::to_string(&payload).expect("json").as_bytes(),
        )
        .await;
        return;
    }

    let Some(target) = target else {
        write_response(
            socket,
            "400 Bad Request",
            &json_headers(),
            b"{\"success\":false,\"error\":\"No target file configured.\"}",
        )
        .await;
        return;
    };

    // Persist (skip the write when the disk already has the content).
    let is_entry = state
        .entry_path
        .as_deref()
        .map(|entry| same_path(entry, &target))
        .unwrap_or(false);
    let current_disk = std::fs::read_to_string(&target).ok();
    if current_disk.as_deref() != Some(to_write.as_str())
        && std::fs::write(&target, &to_write).is_err()
    {
        write_response(
            socket,
            "400 Bad Request",
            &json_headers(),
            b"{\"success\":false,\"error\":\"The source could not be written.\"}",
        )
        .await;
        return;
    }
    if is_entry {
        {
            let mut current = state.source.write().expect("source lock");
            *current = to_write.clone();
        }
    }
    state.version.fetch_add(1, Ordering::Relaxed);
    let _ = state.reload_tx.send("reload");

    let payload = serde_json::json!({
        "success": true,
        "source": to_write,
        "hash": compute_text_hash(&to_write),
        "fileName": file_name_of(&target),
        "componentName": component_name_of(&target),
        "version": state.version.load(Ordering::Relaxed),
    });
    write_response(
        socket,
        "200 OK",
        &json_headers(),
        serde_json::to_string(&payload).expect("json").as_bytes(),
    )
    .await;
}

/// Windows/Unix path equivalence for the entry-file test (the TS compares
/// strings; the kernel also folds separators).
fn same_path(a: &str, b: &str) -> bool {
    let norm = |s: &str| s.replace('\\', "/");
    let (x, y) = (norm(a), norm(b));
    x == y || std::fs::canonicalize(a).map(|c| c == std::fs::canonicalize(b).unwrap_or_default()).unwrap_or(false)
}

/// `/__nova_api/routes` GET: the route table (`/` -> the entry file) plus
/// every `.nv` page the project directory exposes (relative, sorted).
async fn api_routes_get(state: &DevServerState, socket: &mut TcpStream) {
    let mut routes = serde_json::Map::new();
    routes.insert("/".to_string(), Value::String(state.entry_name.clone()));
    for (path, file) in state.routes.read().expect("routes lock").iter() {
        routes.insert(path.clone(), Value::String(file.clone()));
    }
    let mut available_pages = Vec::new();
    if let Some(project_dir) = state.project_dir.as_ref() {
        list_nova_files(project_dir, project_dir, &mut available_pages);
    }
    available_pages.sort();
    let payload = serde_json::json!({
        "success": true,
        "routes": routes,
        "availablePages": available_pages,
    });
    write_response(
        socket,
        "200 OK",
        &json_headers(),
        serde_json::to_string(&payload).expect("json").as_bytes(),
    )
    .await;
}

/// `/__nova_api/routes` POST: create the page (boilerplated `.nv` when the
/// file does not exist yet) and record the route in `nova.project.json`.
async fn api_routes_post(state: Arc<DevServerState>, socket: &mut TcpStream, body: &[u8]) {
    let parsed: Value = match serde_json::from_slice(body) {
        Ok(value) => value,
        Err(_) => {
            write_response(
                socket,
                "400 Bad Request",
                &json_headers(),
                b"{\"success\":false,\"error\":\"Malformed JSON body\"}",
            )
            .await;
            return;
        }
    };
    let route = parsed
        .get("route")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .unwrap_or_default();
    if !route.starts_with('/') {
        write_response(
            socket,
            "400 Bad Request",
            &json_headers(),
            b"{\"success\":false,\"error\":\"Route must start with '/'\"}",
        )
        .await;
        return;
    }
    let Some(project_dir) = state.project_dir.clone() else {
        write_response(
            socket,
            "400 Bad Request",
            &json_headers(),
            b"{\"success\":false,\"error\":\"No project directory loaded.\"}",
        )
        .await;
        return;
    };

    // The TS naming: strip `/^[^letters]$/` from the route segment, capitalize
    // (or "New"), then the "Page" suffix.
    let clean_segment: String = route
        .chars()
        .skip(1)
        .map(|c| if c.is_ascii_alphanumeric() || c == '_' || c == '-' { c } else { '\u{0}' })
        .collect::<String>()
        .replace('\u{0}', "");
    let comp_name = parsed
        .get("componentName")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
        .unwrap_or_else(|| {
            let mut cap = clean_segment.clone();
            if cap.is_empty() {
                cap = "New".to_string();
            } else {
                let mut chars = cap.chars();
                if let Some(first) = chars.next() {
                    cap = first.to_uppercase().to_string() + chars.as_str();
                }
            }
            format!("{}Page", cap)
        });
    let file_name = parsed
        .get("pageFile")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
        .unwrap_or_else(|| {
            if clean_segment.is_empty() {
                "NewPage.nv".to_string()
            } else {
                format!("{}.nv", comp_name)
            }
        });

    let full_file_path = project_dir.join(&file_name);
    if !page_file_inside_project(&project_dir, &full_file_path) {
        write_response(
            socket,
            "400 Bad Request",
            &json_headers(),
            b"{\"success\":false,\"error\":\"New page file is outside the project.\"}",
        )
        .await;
        return;
    }

    if !full_file_path.exists() {
        let boilerplate = format!(
            "component {} {{\n  render {{\n    view(padding: 24, background: \"#0f172a\", color: \"#f8fafc\") {{\n      text(content: \"Page: {}\", color: \"#38bdf8\", font-size: 20)\n      text(content: \"Welcome to the {} route.\", color: \"#94a3b8\")\n    }}\n  }}\n}}\n",
            comp_name, route, comp_name
        );
        if std::fs::write(&full_file_path, &boilerplate).is_err() {
            write_response(
                socket,
                "400 Bad Request",
                &json_headers(),
                b"{\"success\":false,\"error\":\"The page file could not be written.\"}",
            )
            .await;
            return;
        }
    }

    // Record the route in the in-memory table and in nova.project.json.
    {
        let mut table = state.routes.write().expect("routes lock");
        table.retain(|(path, _)| path != &route);
        table.push((route.clone(), file_name.clone()));
    }

    let manifest_path = project_dir.join("nova.project.json");
    let manifest_routes: Value = if manifest_path.exists() {
        match std::fs::read_to_string(&manifest_path) {
            Ok(raw) => match serde_json::from_str::<Value>(&raw) {
                Ok(mut manifest) => {
                    let routes = manifest
                        .as_object_mut()
                        .expect("manifest object")
                        .entry("routes")
                        .or_insert_with(|| Value::Object(serde_json::Map::new()));
                    if let Some(routes_obj) = routes.as_object_mut() {
                        routes_obj.insert(route.clone(), Value::String(file_name.clone()));
                    }
                    let snapshot = manifest
                        .get("routes")
                        .cloned()
                        .unwrap_or_else(|| serde_json::json!({ route.clone(): file_name.clone() }));
                    if std::fs::write(&manifest_path, serde_json::to_string_pretty(&manifest).expect("json")).is_err() {
                        write_response(
                            socket,
                            "400 Bad Request",
                            &json_headers(),
                            b"{\"success\":false,\"error\":\"The manifest could not be written.\"}",
                        )
                        .await;
                        return;
                    }
                    snapshot
                }
                Err(_) => serde_json::json!({ route.clone(): file_name.clone() }),
            },
            Err(_) => serde_json::json!({ route.clone(): file_name.clone() }),
        }
    } else {
        serde_json::json!({ route.clone(): file_name.clone() })
    };

    let _ = state.reload_tx.send("reload");

    let payload = serde_json::json!({
        "success": true,
        "route": route,
        "pageFile": file_name,
        "componentName": comp_name,
        "routes": manifest_routes,
    });
    write_response(
        socket,
        "200 OK",
        &json_headers(),
        serde_json::to_string(&payload).expect("json").as_bytes(),
    )
    .await;
}

/// Studio API: Production Static Export (the TS `ProjectPipeline.exportAsync`
/// endpooint port, slice 6c). Renders the entry with the kernel's own
/// parser + emitter, inlines the route templates exactly like the TS
/// non-split path, copies referenced assets with content hashes, minifies,
/// writes `index.html` atomically, prunes stale build files and records the
/// build manifest.
///
/// Documented divergences: the island bundling (F-82/F-84), the responsive
/// image ladder, the split fragments and the ISR cache are TS-only; the
/// `diagnostics` list is the kernel parse stream (empty on the happy path —
/// the TS list is the full runAsync diagnostic set); the `memory` block
/// reports the kernel's flat `rssMB: "0.00", underBudget: true` because the
/// kernel has no Node RSS probe (the regression tests assert
/// `success`/`outDir`/artifact only, like the TS API-03 suite).
async fn api_export(state: Arc<DevServerState>, socket: &mut TcpStream, body: &[u8]) {
    let parsed: Value = match serde_json::from_slice(body) {
        Ok(value) => value,
        Err(_) => {
            write_response(
                socket,
                "400 Bad Request",
                &json_headers(),
                b"{\"success\":false,\"error\":\"Malformed JSON body\"}",
            )
            .await;
            return;
        }
    };
    let Some(project_dir) = state.project_dir.clone() else {
        // Documented divergence: the TS falls back to `process.cwd()` (it
        // always runs with a workspace loaded); the kernel export is a
        // project-first surface.
        write_response(
            socket,
            "400 Bad Request",
            &json_headers(),
            b"{\"success\":false,\"error\":\"No project directory available\"}",
        )
        .await;
        return;
    };

    let out_dir_value = parsed.get("outDir").and_then(|v| v.as_str());
    let out_dir = out_dir_value.unwrap_or("dist").to_string();
    let minify = match parsed.get("minify") {
        Some(Value::Bool(flag)) => *flag,
        Some(Value::Number(n)) => n.as_f64().unwrap_or(0.0) != 0.0,
        Some(Value::Null) | None => true,
        Some(Value::String(s)) => !s.is_empty(),
        _ => true,
    };
    let optimize_assets = !matches!(
        parsed.get("optimizeAssets"),
        Some(Value::Bool(false))
    );

    // `assertPathInside(projectDir, outDir, "Output directory")` — the lexical
    // form: any `..` component in the joined path escapes the project root.
    let target_out = project_dir.join(&out_dir);
    if target_out
        .components()
        .any(|c| matches!(c, std::path::Component::ParentDir) || c.as_os_str() == "..")
        || !page_file_inside_project(&project_dir, &target_out)
    {
        write_response(
            socket,
            "400 Bad Request",
            &json_headers(),
            b"{\"success\":false,\"error\":\"Output directory must stay inside the project.\"}",
        )
        .await;
        return;
    }

    // The missing-manifest gate of `runAsync` (the API-03 regression shape:
    // the endpoint answers 200 with `success: false`).
    let manifest_path = project_dir.join("nova.project.json");
    if !manifest_path.exists() {
        let payload = serde_json::json!({
            "success": false,
            "outDir": out_dir,
            "diagnostics": [serde_json::json!({
                "id": "diag-no-manifest",
                "code": "NOVA-PROJ-0002",
                "codeKind": "error",
                "severity": "error",
                "impact": "blocking",
                "recovery": "needs-user-action",
                "origin": "nova-project-pipeline",
                "title": "Missing project manifest",
                "message": format!("No 'nova.project.json' found in {}", project_dir.display()),
                "primary": { "uri": "nova.project.json", "start": 0, "end": 0 },
            })],
            "memory": { "rssMB": "0.00", "underBudget": true },
        });
        write_response(
            socket,
            "200 OK",
            &json_headers(),
            serde_json::to_string(&payload).expect("json").as_bytes(),
        )
        .await;
        return;
    }

    let previous = crate::export::read_build_manifest(&target_out);
    let mut emitted: Vec<String> = vec!["index.html".to_string()];

    // The entry render (TS `runAsync`'s compiler.compileToHtmlAsync stand-in).
    let source = state.source.read().expect("source lock").clone();
    let scope = document_render_scope(state.stores.as_ref(), state.state.as_ref());
    let Ok((entry_body, registry)) = html_body_for_document(&source, &scope, None, true) else {
        write_response(
            socket,
            "400 Bad Request",
            &json_headers(),
            b"{\"success\":false,\"error\":\"The entry could not be rendered.\"}",
        )
        .await;
        return;
    };

    // The non-split route templates (web-engine 9382-9510): every manifest
    // route renders to an inline `<template data-nova-route>` plus the
    // `window.__nova_routes` registry, spliced before the first `</body>`.
    let mut route_infos = serde_json::Map::new();
    let mut templates: Vec<String> = Vec::new();
    for (route, file) in state.routes.read().expect("routes lock").iter() {
        let Some(route_source) = std::fs::read_to_string(project_dir.join(file)).ok() else {
            continue;
        };
        let parsed_route = crate::parse_source(&route_source);
        let state_entries: Vec<Value> = parsed_route
            .state
            .iter()
            .map(|s| {
                let mut obj = serde_json::json!({ "name": s.name });
                match &s.initial_value {
                    crate::parser::AttrValue::Str(v) => {
                        obj["initialValue"] = Value::String(v.clone())
                    }
                    crate::parser::AttrValue::Bool(v) => obj["initialValue"] = Value::Bool(*v),
                    crate::parser::AttrValue::Num(v) => obj["initialValue"] = json!(v),
                }
                if let Some(load) = &s.load {
                    obj["load"] = Value::String(load.clone());
                }
                obj
            })
            .collect();
        let (route_state, route_loads) =
            crate::export::initial_state_of_json(&Value::Array(state_entries));
        route_infos.insert(
            route.clone(),
            serde_json::json!({ "loads": route_loads, "state": route_state }),
        );
        let route_scope =
            document_render_scope(state.stores.as_ref(), Some(&route_state));
        if let Ok((route_body, _)) = html_body_for_document(&route_source, &route_scope, None, false)
        {
            templates.push(format!(
                "<template data-nova-route=\"{}\">{}</template>",
                escape_page_text(route),
                route_body
            ));
        }
    }

    // The reactivity script: emitted when the entry carries state or the
    // project has routes (the TS `enableReactivity` decision).
    let mut reactivity = reactivity_inputs(&state);
    reactivity.enable = reactivity.state.is_some() || !route_infos.is_empty();
    let mut html = compose_document(
        &escape_page_text(&state.title),
        &entry_body,
        false,
        false,
        &registry,
        &reactivity,
    );
    if !route_infos.is_empty() {
        let mut script = String::from("<script>window.__nova_routes=");
        script.push_str(&safe_json_str(&value_json(&Value::Object(route_infos))));
        script.push_str(";</script>");
        let joined = format!("{}\n{}\n</body>", templates.join(""), script);
        if let Some(pos) = html.find("</body>") {
            html.replace_range(pos..pos + 7, &joined);
        } else {
            html.push_str(&format!("{}{}", templates.join(""), script));
        }
    }

    if optimize_assets {
        let (html_optimized, asset_files) =
            crate::export::optimize_assets(&html, &project_dir, &target_out.join("assets"));
        html = html_optimized;
        emitted.extend(asset_files);
    }

    if minify {
        html = crate::export::minify_html(&html);
    }

    // The atomic index.html write (TS 10237): a `.tmp` sibling then rename,
    // with the temp file unlinked when the rename fails.
    let _ = std::fs::create_dir_all(&target_out);
    let stamp_ms = crate::assets::now_ms();
    let rand = state.started_at.elapsed().as_nanos();
    let tmp_path = target_out.join(format!(
        "index.html.{}.{}.{}.tmp",
        stamp_ms,
        rand % 1_000_000_u128,
        state.request_count.load(Ordering::Relaxed)
    ));
    let write_ok = std::fs::write(&tmp_path, &html).is_ok() && std::fs::rename(&tmp_path, target_out.join("index.html")).is_ok();
    if !write_ok {
        let _ = std::fs::remove_file(&tmp_path);
        write_response(
            socket,
            "400 Bad Request",
            &json_headers(),
            b"{\"success\":false,\"error\":\"The build output could not be written.\"}",
        )
        .await;
        return;
    }

    // F-08: prune what the previous build generated and this one did not,
    // then manifest what the artifact contains.
    let _pruned = crate::export::prune_stale_build_files(&target_out, previous, &emitted);
    crate::export::write_build_manifest(&target_out);

    let payload = serde_json::json!({
        "success": true,
        "outDir": out_dir,
        "diagnostics": [],
        "memory": { "rssMB": "0.00", "underBudget": true },
    });
    write_response(
        socket,
        "200 OK",
        &json_headers(),
        serde_json::to_string(&payload).expect("json").as_bytes(),
    )
    .await;
}

/// Studio API: the manifest settings theme write (TS 19250). Updates
/// `settings.theme`, `settings.themePreset` (a null or empty string deletes),
/// `settings.themeTokens` and `settings.fonts` in `nova.project.json` and
/// answers with the effective settings. The `memory` block of the TS answer
/// (a `process.memoryUsage` probe) is a documented divergence; the kernel has
/// no Node RSS to report.
async fn api_theme_post(state: Arc<DevServerState>, socket: &mut TcpStream, body: &[u8]) {
    let parsed: Value = match serde_json::from_slice(body) {
        Ok(value) => value,
        Err(_) => {
            write_response(
                socket,
                "400 Bad Request",
                &json_headers(),
                b"{\"success\":false,\"error\":\"Malformed JSON body\"}",
            )
            .await;
            return;
        }
    };

    if let Some(project_dir) = &state.project_dir {
        let manifest_path = project_dir.join("nova.project.json");
        if manifest_path.exists() {
            let Ok(raw) = std::fs::read_to_string(&manifest_path) else {
                write_response(
                    socket,
                    "400 Bad Request",
                    &json_headers(),
                    b"{\"success\":false,\"error\":\"The manifest could not be read.\"}",
                )
                .await;
                return;
            };
            let mut manifest: Value = match serde_json::from_str(&raw) {
                Ok(manifest) => manifest,
                Err(_) => serde_json::Value::Object(serde_json::Map::new()),
            };
            {
                let settings = manifest
                    .as_object_mut()
                    .expect("manifest object")
                    .entry("settings")
                    .or_insert_with(|| Value::Object(serde_json::Map::new()));
                let obj = settings.as_object_mut().expect("settings object");
                if let Some(theme) = parsed.get("theme") {
                    obj.insert("theme".to_string(), theme.clone());
                }
                if let Some(preset) = parsed.get("themePreset") {
                    if preset.is_null() || preset.as_str() == Some("") {
                        obj.remove("themePreset");
                    } else {
                        obj.insert("themePreset".to_string(), preset.clone());
                    }
                }
                if let Some(tokens) = parsed.get("themeTokens") {
                    obj.insert("themeTokens".to_string(), tokens.clone());
                }
                if let Some(fonts) = parsed.get("fonts") {
                    obj.insert("fonts".to_string(), fonts.clone());
                }
            }
            if std::fs::write(&manifest_path, serde_json::to_string_pretty(&manifest).expect("json")).is_err() {
                write_response(
                    socket,
                    "400 Bad Request",
                    &json_headers(),
                    b"{\"success\":false,\"error\":\"The manifest could not be written.\"}",
                )
                .await;
                return;
            }
            let _ = state.reload_tx.send("reload");
        }
    }

    // The effective settings re-read from the (possibly updated) manifest.
    let settings = state
        .project_dir
        .as_ref()
        .map(|dir| dir.join("nova.project.json"))
        .filter(|path| path.exists())
        .and_then(|path| std::fs::read_to_string(path).ok())
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
        .map(|manifest| manifest.get("settings").cloned().unwrap_or_default())
        .unwrap_or_default();
    let mut payload = serde_json::Map::new();
    payload.insert("success".to_string(), Value::Bool(true));
    payload.insert(
        "theme".to_string(),
        Value::String(
            settings
                .get("theme")
                .and_then(|v| v.as_str())
                .filter(|v| !v.is_empty())
                .unwrap_or("dark")
                .to_string(),
        ),
    );
    if let Some(preset) = settings.get("themePreset").filter(|v| !v.is_null()) {
        payload.insert("themePreset".to_string(), preset.clone());
    }
    payload.insert(
        "themeTokens".to_string(),
        settings
            .get("themeTokens")
            .cloned()
            .unwrap_or_else(|| serde_json::json!({})),
    );
    payload.insert(
        "fonts".to_string(),
        settings
            .get("fonts")
            .cloned()
            .unwrap_or_else(|| serde_json::json!([])),
    );
    write_response(
        socket,
        "200 OK",
        &json_headers(),
        serde_json::to_string(&Value::Object(payload)).expect("json").as_bytes(),
    )
    .await;
}

/// The splitmix64 u64 behind the page-generated node identifiers (the TS
/// `Math.random()` salt of `node-<ts>-<rand>`); deterministic mix over a
/// boot-time seed, no thread-shared generator handle needed.
static NODE_RNG: AtomicU64 = AtomicU64::new(0);

fn node_random() -> u64 {
    let seed_source = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0x5eed)
        ^ (std::process::id() as u64).wrapping_mul(0x9E3779B97F4A7C15);
    let s = match NODE_RNG.compare_exchange(0, seed_source, Ordering::SeqCst, Ordering::Relaxed) {
        Ok(_) => seed_source,
        Err(prev) => prev,
    };
    NODE_RNG.fetch_add(1, Ordering::Relaxed);
    let mut z = s.wrapping_add(0x9E3779B97F4A7C15);
    z = (z ^ (z >> 30)).wrapping_mul(0xBF58476D1CE4E5B9);
    z = (z ^ (z >> 27)).wrapping_mul(0x94D049BB133111EB);
    z ^ (z >> 31)
}

/// JS `Number.toString(36)` (the TS `Math.random().toString(36)` salt digits).
fn base36(mut value: u64) -> String {
    const DIGITS: &[u8; 36] = b"0123456789abcdefghijklmnopqrstuvwxyz";
    let mut out = String::new();
    while value > 0 {
        out.push(DIGITS[(value % 36) as usize] as char);
        value /= 36;
    }
    if out.is_empty() {
        out.push('0');
    }
    out.chars().rev().collect()
}

/// The TS `Date.now().toString(36)` salt for the fresh node ids.
fn now_base36() -> String {
    base36(
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0),
    )
}

/// TS: `node-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`.
fn generated_node_id() -> String {
    let salt: String = base36(node_random()).chars().take(5).collect();
    format!("node-{}-{}", now_base36(), salt)
}

/// TS: `text-...` for string children (the kernel tree stores them as text
/// nodes; fresh ids keep the duplicate-id discipline).
fn generated_text_id() -> String {
    let salt: String = base36(node_random()).chars().take(5).collect();
    format!("text-{}-{}", now_base36(), salt)
}

/// TS `Operation`-shaped JSON -> kernel `ElementNode` (kernel defaults cover
/// the TS "if missing -> {}" coercions; string children become text nodes).
fn json_to_node(value: &Value, depth: usize) -> ElementNode {
    let mut node = ElementNode::default();
    if depth > crate::print::MAX_SERIALIZE_DEPTH {
        return node;
    }
    if let Some(tag) = value.get("tag").and_then(|v| v.as_str()) {
        node.tag = tag.to_string();
    }
    if node.tag.is_empty() {
        if let Some(ty) = value.get("type").and_then(|v| v.as_str()) {
            node.tag = ty.to_string();
        }
    }
    if let Some(id) = value.get("id").and_then(|v| v.as_str()) {
        if !id.trim().is_empty() {
            node.id = id.to_string();
        }
    }
    if node.id.is_empty() {
        node.id = generated_node_id();
    }
    if let Some(attrs) = value.get("attributes").and_then(|v| v.as_object()) {
        for (key, attr) in attrs {
            if let Some(av) = attr_from_json(Some(attr)) {
                node.attributes.set(key.clone(), av);
            }
        }
    }
    if let Some(styles) = value.get("styles").and_then(|v| v.as_object()) {
        for (key, style) in styles {
            if let Some(sv) = attr_from_json(Some(style)) {
                node.styles.set(key.clone(), sv);
            }
        }
    }
    if let Some(children) = value.get("children").and_then(|v| v.as_array()) {
        for child in children {
            match child {
                Value::String(text) => {
                    let mut text_node = ElementNode {
                        tag: "text".to_string(),
                        id: generated_text_id(),
                        ..ElementNode::default()
                    };
                    text_node.attributes.set(
                        "content".to_string(),
                        AttrValue::Str(text.clone()),
                    );
                    node.children.push(text_node);
                }
                child_json if child_json.is_object() => {
                    node.children.push(json_to_node(child_json, depth + 1));
                }
                _ => {}
            }
        }
    }
    node
}

/// The attribute value from its JSON spelling (`string | number | boolean`,
/// everything else rejected like the TS `op.value` semantics).
fn attr_from_json(value: Option<&Value>) -> Option<AttrValue> {
    match value? {
        Value::String(text) => Some(AttrValue::Str(text.clone())),
        Value::Bool(b) => Some(AttrValue::Bool(*b)),
        n @ Value::Number(_) => n.as_f64().map(AttrValue::Num),
        _ => None,
    }
}

/// TS rawOp -> kernel `OpRequest` (the handler coercion with the alias types).
/// A leave documented in server-slice notes: TS passes unknown types through
/// as raw ops that fall out of the `applyOperation` switch untouched (and bump
/// the undo stack); the kernel refuses them up front.
fn coerce_operation(body: &Value) -> Result<OpRequest, String> {
    let kind = body.get("type").and_then(|v| v.as_str()).unwrap_or("");
    match kind {
        "set-property" | "set_attribute" => {
            let value = attr_from_json(body.get("value"))
                .ok_or_else(|| "The operation requires a 'value'.".to_string())?;
            Ok(OpRequest::SetProperty {
                target_id: body.get("targetId").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                key: body.get("key").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                value,
            })
        }
        "set-style" | "set_style" => {
            let value = attr_from_json(body.get("value"))
                .ok_or_else(|| "The operation requires a 'value'.".to_string())?;
            Ok(OpRequest::SetStyle {
                target_id: body.get("targetId").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                property: body
                    .get("property")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string(),
                value,
            })
        }
        "insert-node" | "insert_child" => {
            let empty = serde_json::json!({});
            let incoming = body
                .get("node")
                .filter(|v| v.is_object())
                .or_else(|| body.get("child").filter(|v| v.is_object()))
                .unwrap_or(&empty);
            let parent_id = body
                .get("parentId")
                .and_then(|v| v.as_str())
                .or_else(|| body.get("targetId").and_then(|v| v.as_str()))
                .unwrap_or("")
                .to_string();
            let index = body
                .get("index")
                .and_then(|v| v.as_f64())
                .filter(|f| *f >= 0.0)
                .map(|f| f as usize);
            let node = json_to_node(incoming, 0);
            Ok(OpRequest::InsertNode {
                parent_id,
                node,
                index,
            })
        }
        "remove-node" | "remove_child" => Ok(OpRequest::RemoveNode {
            target_id: body.get("targetId").and_then(|v| v.as_str()).unwrap_or("").to_string(),
        }),
        "move-node" | "move_node" => {
            let new_index = body
                .get("newIndex")
                .and_then(|v| v.as_f64())
                .or_else(|| body.get("index").and_then(|v| v.as_f64()))
                .unwrap_or(0.0);
            Ok(OpRequest::MoveNode {
                target_id: body
                    .get("targetId")
                    .and_then(|v| v.as_str())
                    .or_else(|| body.get("id").and_then(|v| v.as_str()))
                    .or_else(|| body.get("nodeId").and_then(|v| v.as_str()))
                    .unwrap_or("")
                    .to_string(),
                new_parent_id: body
                    .get("newParentId")
                    .and_then(|v| v.as_str())
                    .or_else(|| body.get("parentId").and_then(|v| v.as_str()))
                    .unwrap_or("")
                    .to_string(),
                new_index: new_index.max(0.0) as usize,
            })
        }
        other => Err(format!(
            "Unknown operation type '{}'. Expected 'set-property', 'set-style', 'insert-node', 'remove-node' or 'move-node'.",
            other
        )),
    }
}

/// The element-tree JSON for the API answer (the TS `document.toJSON()`:
/// every node with its resolved `parentId`, the key omitted on the root).
fn document_tree_json(node: &ElementNode, parent: Option<&str>) -> Value {
    let mut map = serde_json::Map::new();
    map.insert("id".to_string(), Value::String(node.id.clone()));
    map.insert("tag".to_string(), Value::String(node.tag.clone()));
    map.insert("attributes".to_string(), node.attributes.to_json());
    map.insert("styles".to_string(), node.styles.to_json());
    map.insert(
        "children".to_string(),
        Value::Array(
            node.children
                .iter()
                .map(|c| document_tree_json(c, Some(&node.id)))
                .collect::<Vec<Value>>(),
        ),
    );
    if let Some(parent_id) = parent {
        map.insert(
            "parentId".to_string(),
            Value::String(parent_id.to_string()),
        );
    }
    Value::Object(map)
}

/// TS `fileNameOfOperation` (the sync-diagnostic uri).
fn file_name_of_operation(target_id: &str) -> &str {
    if target_id.is_empty() {
        "source"
    } else {
        target_id
    }
}

/// The sync-diagnostic a failed write-back carries (TS `makeSyncDiagnostic`
/// with `DiagnosticCodes.SYNC_MISSING_MAP`, `NOVA-SYNC-4004`).
fn sync_missing_map_diag(file_name: &str, message: &str, revision: u64) -> Value {
    serde_json::json!({
        "id": format!("diag-sync-NOVA-SYNC-4004-{}", file_name),
        "code": "NOVA-SYNC-4004",
        "severity": "warning",
        "impact": "degraded",
        "recovery": "needs-user-action",
        "origin": "nova-source-sync",
        "title": "Source changed externally",
        "message": message,
        "fingerprint": format!("fp:NOVA-SYNC-4004:{}", file_name),
        "projectRevision": revision,
        "primary": { "uri": file_name, "start": 0, "end": 0 },
    })
}

/// Load the document bundle from the live source (TS `loadActiveDocument`).
fn load_document(state: &DevServerState) -> Result<DocumentMemory, String> {
    let source = state.source.read().expect("source lock").clone();
    let parsed = crate::parse_source(&source);
    let root = parsed
        .root
        .ok_or_else(|| "No active document loaded".to_string())?;
    let doc = ProjectDocument::new(root)?;
    Ok(DocumentMemory {
        doc,
        component_name: parsed.component_name.unwrap_or_else(|| "App".to_string()),
        props: parsed.props,
        state: parsed.state,
    })
}

/// The `std::Mutex` guard must not cross an await, so every handler runs the
/// mutation inside a sync phase first.
fn ensure_document(
    state: &DevServerState,
    guard: &mut std::sync::MutexGuard<'_, Option<DocumentMemory>>,
) -> Result<(), ()> {
    if guard.is_none() {
        let memory = load_document(state).map_err(|_| ())?;
        **guard = Some(memory);
    }
    Ok(())
}

enum DocOutcome {
    NoDoc,
    UnknownOp(String),
    /// success=false with the SYNC-4004 diagnostics payload.
    Refused {
        error: String,
        target: String,
        revision: u64,
    },
    Applied {
        document: Value,
        can_undo: bool,
        can_redo: bool,
        printed: String,
    },
}

/// The synchronous mutation phase of the operation POST.
fn run_operation(state: &DevServerState, body: &Value) -> DocOutcome {
    let op = match coerce_operation(body) {
        Ok(op) => op,
        Err(message) => return DocOutcome::UnknownOp(message),
    };
    let mut guard = state.document.lock().expect("document lock");
    if ensure_document(state, &mut guard).is_err() {
        return DocOutcome::NoDoc;
    }
    let memory = guard.as_mut().expect("loaded above");
    let target = file_name_of_operation(
        body.get("targetId")
            .and_then(|v| v.as_str())
            .or_else(|| body.get("id").and_then(|v| v.as_str()))
            .or_else(|| body.get("nodeId").and_then(|v| v.as_str()))
            .unwrap_or(""),
    );
    let revision = state.version.load(Ordering::Relaxed);
    let result = memory.doc.apply(op);
    if !result.success {
        return DocOutcome::Refused {
            error: result.error.clone().unwrap_or_default(),
            target: target.to_string(),
            revision,
        };
    }
    let printed = print_nova_component(
        &memory.component_name,
        &memory.doc.root_clone(),
        Some(&memory.props),
        Some(&memory.state),
    );
    DocOutcome::Applied {
        document: document_tree_json(&memory.doc.root_clone(), None),
        can_undo: memory.doc.can_undo(),
        can_redo: memory.doc.can_redo(),
        printed,
    }
}

async fn api_operation_post(state: Arc<DevServerState>, socket: &mut TcpStream, body: &[u8]) {
    let parsed: Value = match serde_json::from_slice(body) {
        Ok(value) => value,
        Err(_) => {
            write_response(
                socket,
                "400 Bad Request",
                &json_headers(),
                b"{\"success\":false,\"error\":\"Malformed JSON body\"}",
            )
            .await;
            return;
        }
    };
    match run_operation(&state, &parsed) {
        DocOutcome::NoDoc => {
            write_response(
                socket,
                "400 Bad Request",
                &json_headers(),
                b"{\"success\":false,\"error\":\"No active document loaded\"}",
            )
            .await;
        }
        DocOutcome::UnknownOp(message) => {
            write_response(
                socket,
                "400 Bad Request",
                &json_headers(),
                format!(
                    "{{\"success\":false,\"error\":{}}}",
                    serde_json::to_string(&message).expect("error json")
                )
                .as_bytes(),
            )
            .await;
        }
        DocOutcome::Refused {
            error,
            target,
            revision,
        } => {
            let payload = serde_json::json!({
                "success": false,
                "error": error,
                "diagnostics": [sync_missing_map_diag(
                    &target,
                    &format!(
                        "The visual edit could not be mapped onto the current source: {}",
                        error
                    ),
                    revision,
                )],
            });
            write_response(
                socket,
                "400 Bad Request",
                &json_headers(),
                serde_json::to_string(&payload).expect("json").as_bytes(),
            )
            .await;
        }
        DocOutcome::Applied {
            document,
            can_undo,
            can_redo,
            printed,
        } => {
            if let Some(entry_path) = state.entry_path.clone() {
                let _ = std::fs::write(&entry_path, &printed);
                *state.source.write().expect("source lock") = printed;
            }
            let _ = state.reload_tx.send("reload");
            let payload = serde_json::json!({
                "success": true,
                "document": document,
                "canUndo": can_undo,
                "canRedo": can_redo,
            });
            write_response(
                socket,
                "200 OK",
                &json_headers(),
                serde_json::to_string(&payload).expect("json").as_bytes(),
            )
            .await;
        }
    }
}

/// The undo/redo response pieces after the synchronous phase.
struct ReversalOutcome {
    no_doc: bool,
    changed: bool,
    document: Value,
    can_undo: bool,
    can_redo: bool,
    printed: Option<String>,
}

/// The synchronous undo/redo phase (drives `ProjectDocument::undo`/`redo`
/// through `ensure_document` first).
fn run_reversal<F>(state: &DevServerState, step: F) -> ReversalOutcome
where
    F: FnOnce(&mut DocumentMemory) -> bool,
{
    let mut guard = state.document.lock().expect("document lock");
    if ensure_document(state, &mut guard).is_err() {
        return ReversalOutcome {
            no_doc: true,
            changed: false,
            document: Value::Null,
            can_undo: false,
            can_redo: false,
            printed: None,
        };
    }
    let memory = guard.as_mut().expect("loaded above");
    let changed = step(memory);
    let printed = if changed {
        Some(print_nova_component(
            &memory.component_name,
            &memory.doc.root_clone(),
            Some(&memory.props),
            Some(&memory.state),
        ))
    } else {
        None
    };
    ReversalOutcome {
        no_doc: false,
        changed,
        document: document_tree_json(&memory.doc.root_clone(), None),
        can_undo: memory.doc.can_undo(),
        can_redo: memory.doc.can_redo(),
        printed,
    }
}

async fn api_undo_post(state: Arc<DevServerState>, socket: &mut TcpStream) {
    let outcome = run_reversal(&state, |memory| memory.doc.undo());
    if outcome.no_doc {
        write_response(
            socket,
            "400 Bad Request",
            &json_headers(),
            b"{\"success\":false,\"error\":\"No active document\"}",
        )
        .await;
        return;
    }
    if let Some(printed) = &outcome.printed {
        if let Some(entry_path) = state.entry_path.clone() {
            let _ = std::fs::write(&entry_path, printed);
            *state.source.write().expect("source lock") = printed.clone();
        }
        let _ = state.reload_tx.send("reload");
    }
    let payload = serde_json::json!({
        "success": true,
        "undone": outcome.changed,
        "document": outcome.document,
        "canUndo": outcome.can_undo,
        "canRedo": outcome.can_redo,
    });
    write_response(
        socket,
        "200 OK",
        &json_headers(),
        serde_json::to_string(&payload).expect("json").as_bytes(),
    )
    .await;
}

async fn api_redo_post(state: Arc<DevServerState>, socket: &mut TcpStream) {
    let outcome = run_reversal(&state, |memory| memory.doc.redo());
    if outcome.no_doc {
        write_response(
            socket,
            "400 Bad Request",
            &json_headers(),
            b"{\"success\":false,\"error\":\"No active document\"}",
        )
        .await;
        return;
    }
    if let Some(printed) = &outcome.printed {
        if let Some(entry_path) = state.entry_path.clone() {
            let _ = std::fs::write(&entry_path, printed);
            *state.source.write().expect("source lock") = printed.clone();
        }
        let _ = state.reload_tx.send("reload");
    }
    let payload = serde_json::json!({
        "success": true,
        "redone": outcome.changed,
        "document": outcome.document,
        "canUndo": outcome.can_undo,
        "canRedo": outcome.can_redo,
    });
    write_response(
        socket,
        "200 OK",
        &json_headers(),
        serde_json::to_string(&payload).expect("json").as_bytes(),
    )
    .await;
}

/// The name-shaped component id (`/^[A-Z][A-Za-z0-9_]*$/`, the TS regex the
/// project scan applies to the page basenames).
fn is_component_case_name(value: &str) -> bool {
    let mut chars = value.chars();
    match chars.next() {
        Some(c) if c.is_ascii_uppercase() => {
            chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
        }
        _ => false,
    }
}

/// The `AttrValue` as the TS wire JSON (`string | number | boolean`).
pub fn attr_value_json(value: &AttrValue) -> Value {
    match value {
        AttrValue::Str(s) => Value::String(s.clone()),
        AttrValue::Bool(b) => Value::Bool(*b),
        AttrValue::Num(n) => json!(n),
    }
}

/// The parsed props list as the TS wire JSON (`defaultValue` only when set).
fn props_json(props: &[ComponentProp]) -> Value {
    let entries: Vec<Value> = props
        .iter()
        .map(|prop| {
            let mut map = serde_json::Map::new();
            map.insert("name".to_string(), Value::String(prop.name.clone()));
            if let Some(default) = &prop.default_value {
                map.insert("defaultValue".to_string(), attr_value_json(default));
            }
            Value::Object(map)
        })
        .collect();
    Value::Array(entries)
}

/// The parsed state list as the TS wire JSON (`load` only when declared).
fn state_json(entries: &[ComponentState]) -> Value {
    let list: Vec<Value> = entries
        .iter()
        .map(|entry| {
            let mut map = serde_json::Map::new();
            map.insert("name".to_string(), Value::String(entry.name.clone()));
            map.insert("initialValue".to_string(), attr_value_json(&entry.initial_value));
            if let Some(load) = &entry.load {
                map.insert("load".to_string(), Value::String(load.clone()));
            }
            Value::Object(map)
        })
        .collect();
    Value::Array(list)
}

/// The raw `nova.project.json` when the project dir has one.
fn manifest_json(state: &DevServerState) -> Option<Value> {
    let path = state.project_dir.as_ref()?.join("nova.project.json");
    let raw = std::fs::read_to_string(path).ok()?;
    serde_json::from_str(&raw).ok()
}

/// `GET /__nova_api/project`: the Studio boot snapshot (the TS component
/// survey of name/pages/registry/theme/document state; the `memory` block and
/// the boot-diagnostics list stay documented divergences).
async fn api_project_get(state: Arc<DevServerState>, socket: &mut TcpStream) {
    // The document slot mirrors the TS `currentDocument` (a load happens when
    // nothing is loaded; the props/state come from the same parse).
    let (tree_json, can_undo, can_redo, props, state_list, component_name) = {
        let mut guard = state.document.lock().expect("document lock");
        if ensure_document(&state, &mut guard).is_err() {
            // A broken source: TS reports the last loaded document; the
            // kernel reports nothing loaded.
            (Value::Null, false, false, Value::Array(vec![]), Value::Array(vec![]), String::new())
        } else {
            let memory = guard.as_mut().expect("loaded above");
            (
                document_tree_json(&memory.doc.root_clone(), None),
                memory.doc.can_undo(),
                memory.doc.can_redo(),
                props_json(&memory.props),
                state_json(&memory.state),
                memory.component_name.clone(),
            )
        }
    };

    // The project pages scan (+ custom components filter).
    let mut custom: Vec<String> = Vec::new();
    if let Some(project_dir) = &state.project_dir {
        if project_dir.exists() {
            let mut files: Vec<String> = Vec::new();
            list_nova_files(project_dir, project_dir, &mut files);
            for file in files {
                let stem = std::path::Path::new(&file)
                    .file_stem()
                    .map(|s| s.to_string_lossy().to_string())
                    .unwrap_or_default();
                if is_component_case_name(&stem)
                    && stem != component_name
                    && !custom.contains(&stem)
                {
                    custom.push(stem);
                }
            }
        }
    }
    custom.sort();

    // effective settings off the manifest (the TS `manifest?.settings`).
    let manifest = manifest_json(&state).unwrap_or(Value::Null);
    let settings = manifest.get("settings").cloned().unwrap_or(Value::Null);
    let app_name = manifest
        .get("name")
        .and_then(|v| v.as_str())
        .filter(|v| !v.is_empty())
        .map(|v| v.to_string())
        .unwrap_or_else(|| {
            if component_name.is_empty() {
                "Nova App".to_string()
            } else {
                component_name.clone()
            }
        });
    let mut payload = serde_json::Map::new();
    payload.insert("success".to_string(), Value::Bool(true));
    payload.insert("appName".to_string(), Value::String(app_name));
    payload.insert(
        "entryFile".to_string(),
        Value::String(state.entry_name.clone()),
    );
    payload.insert("entryComponentName".to_string(), Value::String(component_name));
    payload.insert("customComponents".to_string(), json!(custom));
    payload.insert("props".to_string(), props);
    payload.insert("state".to_string(), state_list);
    payload.insert("document".to_string(), tree_json);
    payload.insert("canUndo".to_string(), Value::Bool(can_undo));
    payload.insert("canRedo".to_string(), Value::Bool(can_redo));
    payload.insert(
        "theme".to_string(),
        Value::String(
            settings
                .get("theme")
                .and_then(|v| v.as_str())
                .filter(|v| !v.is_empty())
                .unwrap_or("dark")
                .to_string(),
        ),
    );
    if let Some(preset) = settings.get("themePreset").filter(|v| !v.is_null()) {
        payload.insert("themePreset".to_string(), preset.clone());
    }
    payload.insert(
        "themeTokens".to_string(),
        settings.get("themeTokens").cloned().unwrap_or_else(|| json!({})),
    );
    payload.insert(
        "fonts".to_string(),
        settings.get("fonts").cloned().unwrap_or_else(|| json!([])),
    );
    payload.insert("diagnostics".to_string(), json!([]));
    write_response(
        socket,
        "200 OK",
        &json_headers(),
        serde_json::to_string(&Value::Object(payload)).expect("json").as_bytes(),
    )
    .await;
}

/// `GET /__nova_api/state`: the entry component's name + parsed prop/state
/// lists (offsets: the type declarations stay the TS shapes).
async fn api_state_get(state: Arc<DevServerState>, socket: &mut TcpStream) {
    let source = state.source.read().expect("source lock").clone();
    let parsed = crate::parse_source(&source);
    let payload = json!({
        "success": true,
        "componentName": parsed.component_name.unwrap_or_default(),
        "state": state_json(&parsed.state),
        "props": props_json(&parsed.props),
    });
    write_response(
        socket,
        "200 OK",
        &json_headers(),
        serde_json::to_string(&payload).expect("json").as_bytes(),
    )
    .await;
}

/// `POST /__nova_api/state`: swap one state variable's `initialValue` (the
/// TS api_mutation), then persist the canonical reprint like the journal
/// operations do. The TS endpoint is NOT capability-gated.
async fn api_state_post(state: Arc<DevServerState>, socket: &mut TcpStream, body: &[u8]) {
    let parsed: Value = match serde_json::from_slice(body) {
        Ok(value) => value,
        Err(_) => {
            write_response(
                socket,
                "400 Bad Request",
                &json_headers(),
                b"{\"success\":false,\"error\":\"Malformed JSON body\"}",
            )
            .await;
            return;
        }
    };
    let key = parsed.get("key").and_then(|v| v.as_str()).unwrap_or("");
    if key.is_empty() {
        write_response(
            socket,
            "400 Bad Request",
            &json_headers(),
            b"{\"success\":false,\"error\":\"Missing or invalid 'key' parameter.\"}",
        )
        .await;
        return;
    }

    // Sync phase (all lock-held work -> defer the response writes).
    enum StateOutcome {
        NotFound(String),
        Mutated(String),
    }
    let outcome = {
        let mut guard = state.document.lock().expect("document lock");
        if ensure_document(&state, &mut guard).is_err() {
            StateOutcome::NotFound("No active document loaded".to_string())
        } else {
            let memory = guard.as_mut().expect("loaded above");
            match memory.state.iter_mut().find(|s| s.name == key) {
                None => StateOutcome::NotFound(format!(
                    "No state entry '{}' on component '{}'.",
                    key, memory.component_name
                )),
                Some(entry) => {
                    let value = parsed.get("value").cloned().unwrap_or(Value::Null);
                    // The TS type keeps `string | number | boolean`; anything
                    // else lands as the TS `String(value)` spelling of it.
                    entry.initial_value = match &value {
                        Value::String(s) => AttrValue::Str(s.clone()),
                        Value::Number(_) | Value::Bool(_) => {
                            attr_from_json(Some(&value))
                                .unwrap_or(AttrValue::Str(value.to_string()))
                        }
                        other => AttrValue::Str(ts_string_of_state(other)),
                    };

                    let printed = print_nova_component(
                        &memory.component_name,
                        &memory.doc.root_clone(),
                        Some(&memory.props),
                        Some(&memory.state),
                    );
                    if let Some(entry_path) = state.entry_path.clone() {
                        let _ = std::fs::write(&entry_path, &printed);
                        *state.source.write().expect("source lock") = printed;
                    }
                    let _ = state.reload_tx.send("reload");

                    let payload = json!({
                        "success": true,
                        "key": key,
                        "value": value,
                        "action": parsed
                            .get("action")
                            .and_then(|v| v.as_str())
                            .unwrap_or("api_mutation"),
                        "state": state_json(&memory.state),
                    });
                    StateOutcome::Mutated(serde_json::to_string(&payload).expect("json"))
                }
            }
        }
    };
    match outcome {
        StateOutcome::NotFound(error) => {
            let (status, payload) = if error == "No active document loaded" {
                (
                    "400 Bad Request",
                    json!({ "success": false, "error": error }).to_string(),
                )
            } else {
                (
                    "404 Not Found",
                    json!({ "success": false, "error": error }).to_string(),
                )
            };
            write_response(socket, status, &json_headers(), payload.as_bytes()).await;
        }
        StateOutcome::Mutated(body) => {
            write_response(socket, "200 OK", &json_headers(), body.as_bytes()).await;
        }
    }
}

/// The `initialValue` spelling of an exotic JSON value (the TS `String(value)`).
fn ts_string_of_state(value: &Value) -> String {
    match value {
        Value::Object(_) => "[object Object]".to_string(),
        Value::Array(items) => items
            .iter()
            .map(|item| match item {
                Value::String(s) => s.clone(),
                Value::Number(n) => n.to_string(),
                Value::Bool(b) => b.to_string(),
                Value::Null => "null".to_string(),
                Value::Object(_) => "[object Object]".to_string(),
                Value::Array(inner) => inner
                    .iter()
                    .map(|v| match v {
                        Value::String(s) => s.clone(),
                        Value::Number(n) => n.to_string(),
                        Value::Bool(b) => b.to_string(),
                        _ => String::new(),
                    })
                    .collect::<Vec<_>>()
                    .join(","),
            })
            .collect::<Vec<_>>()
            .join(","),
        _ => value.to_string(),
    }
}

/// `GET /__nova_api/motion`: the effective motion document (the boot-validated
/// TS `projectMotion`; the kernel re-validates the manifest per request, a
/// staleness nuance only under external manifest edits).
async fn api_motion_get(state: Arc<DevServerState>, socket: &mut TcpStream) {
    let manifest = manifest_json(&state);
    let raw_motion = manifest.as_ref().and_then(|m| m.get("motion"));
    let validation = crate::motion::validate_motion(raw_motion, "nova.project.json", 1);
    // The TS boot keeps `projectMotion` only when the validation passed; an
    // invalid manifest motion serves the default empty document.
    let motion = if validation.valid {
        validation.motion
    } else {
        None
    }
    .unwrap_or_else(|| json!({ "animations": [] }));
    let payload = json!({ "success": true, "motion": motion });
    write_response(
        socket,
        "200 OK",
        &json_headers(),
        serde_json::to_string(&payload).expect("json").as_bytes(),
    )
    .await;
}

/// `POST /__nova_api/motion`: validate + persist the normalized document into
/// the manifest (the TS keeps the raw order; only `motion` is assigned) and
/// broadcast the reload.
async fn api_motion_post(state: Arc<DevServerState>, socket: &mut TcpStream, body: &[u8]) {
    let parsed: Value = match serde_json::from_slice(body) {
        Ok(value) => value,
        Err(_) => {
            write_response(
                socket,
                "400 Bad Request",
                &json_headers(),
                b"{\"success\":false,\"error\":\"Malformed JSON body\"}",
            )
            .await;
            return;
        }
    };
    let validation = crate::motion::validate_motion(
        parsed.get("motion").filter(|v| !v.is_null()),
        "nova.project.json",
        1,
    );
    if !validation.valid {
        let payload = json!({
            "success": false,
            "error": "Invalid motion document.",
            "diagnostics": validation.diagnostics,
        });
        write_response(
            socket,
            "400 Bad Request",
            &json_headers(),
            serde_json::to_string(&payload).expect("json").as_bytes(),
        )
        .await;
        return;
    }
    let motion = validation.motion.clone().expect("valid has motion");

    if let Some(project_dir) = &state.project_dir {
        let manifest_path = project_dir.join("nova.project.json");
        if manifest_path.exists() {
            if let Ok(raw) = std::fs::read_to_string(&manifest_path) {
                if let Ok(mut manifest) = serde_json::from_str::<Value>(&raw) {
                    if let Some(object) = manifest.as_object_mut() {
                        object.insert("motion".to_string(), motion.clone());
                    }
                    let _ = std::fs::write(
                        &manifest_path,
                        serde_json::to_string_pretty(&manifest).expect("json"),
                    );
                    let _ = state.reload_tx.send("reload");
                }
            }
        }
    }

    let payload = json!({
        "success": true,
        "motion": motion,
        "diagnostics": validation.diagnostics,
    });
    write_response(
        socket,
        "200 OK",
        &json_headers(),
        serde_json::to_string(&payload).expect("json").as_bytes(),
    )
    .await;
}

/// The base64 decoder matching `Buffer.from(value, "base64")` semantics:
/// invalid characters and padding are skipped, so a broken payload decode
/// never throws (an empty result reports the "decoded payload is empty" 400).
fn base64_decode_lenient(input: &str) -> Vec<u8> {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out: Vec<u8> = Vec::with_capacity(input.len() / 4 * 3);
    let mut buffer: u32 = 0;
    let mut bits: u32 = 0;
    for ch in input.chars() {
        if ch == '=' || ch.is_whitespace() {
            continue;
        }
        let byte = ch as u8;
        let Some(idx) = ALPHABET.iter().position(|b| *b == byte) else {
            continue;
        };
        buffer = (buffer << 6) | idx as u32;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push(((buffer >> bits) & 0xFF) as u8);
        }
    }
    out
}

/// The TS wire shape of a library snippet node: the parsed tree with fresh,
/// collision-free ids (`lib-<stamp36>-<counter>-<tag>`) and no `parentId`
/// (the parser tree, not a document tree).
fn regenerator_json(node: &ElementNode, parent: Option<&str>) -> Value {
    let mut map = serde_json::Map::new();
    map.insert("id".to_string(), Value::String(node.id.clone()));
    map.insert("tag".to_string(), Value::String(node.tag.clone()));
    map.insert("attributes".to_string(), node.attributes.to_json());
    map.insert("styles".to_string(), node.styles.to_json());
    map.insert(
        "children".to_string(),
        Value::Array(
            node.children
                .iter()
                .map(|c| regenerator_json(c, Some(&node.id)))
                .collect::<Vec<Value>>(),
        ),
    );
    if let Some(parent_id) = parent {
        map.insert("parentId".to_string(), Value::String(parent_id.to_string()));
    }
    Value::Object(map)
}

/// The TS `STUDIO_DUPLICATE_ID_REGENERATOR`: fresh millisecond-stamped ids.
fn regenerate_library_ids(root: &mut ElementNode) {
    static SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let stamp = ts_base36(crate::assets::now_ms(), &SEQ);
    let mut counter: usize = 0;
    walk_regen(root, &stamp, &mut counter);
}

fn walk_regen(node: &mut ElementNode, stamp: &str, counter: &mut usize) {
    let id = format!("lib-{}-{}-{}", stamp, counter, node.tag);
    *counter += 1;
    node.id = id;
    for child in node.children.iter_mut() {
        walk_regen(child, stamp, counter);
    }
}

/// A millisecond timestamp in base36 (the TS `Date.now().toString(36)`).
fn ts_base36(value: u64, seq: &std::sync::atomic::AtomicU64) -> String {
    // Two picks inside one millisecond must not collide; the atomic folds a
    // sub-millisecond sequence into the stamp's low digits.
    let seq = seq.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    base36((value & !0xFFF) | (seq & 0xFFF))
}


/// `GET /__nova_api/snippets`: the component library index (name/category/
/// byte size per entry).
async fn api_snippets_get(state: Arc<DevServerState>, socket: &mut TcpStream) {
    let _ = &state;
    let snippets: Vec<Value> = crate::snippets::LIBRARY
        .iter()
        .map(|s| {
            json!({
                "name": s.name,
                "category": crate::snippets::library_category_of(s.name),
                "bytes": s.source.len(),
            })
        })
        .collect();
    let payload = json!({ "success": true, "snippets": snippets });
    write_response(
        socket,
        "200 OK",
        &json_headers(),
        serde_json::to_string(&payload).expect("json").as_bytes(),
    )
    .await;
}

/// `POST /__nova_api/snippet`: resolve a library source, parse it through the
/// bare auto-entry, regenerate collision-free ids and hand the node back.
async fn api_snippet_post(state: Arc<DevServerState>, socket: &mut TcpStream, body: &[u8]) {
    let _ = &state;
    let parsed_body: Value = match serde_json::from_slice(body) {
        Ok(value) => value,
        Err(_) => {
            write_response(
                socket,
                "400 Bad Request",
                &json_headers(),
                b"{\"success\":false,\"error\":\"Malformed JSON body\"}",
            )
            .await;
            return;
        }
    };
    let name = parsed_body
        .get("name")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let Some(snippet) = crate::snippets::snippet_by_name(name) else {
        write_response(
            socket,
            "404 Not Found",
            &json_headers(),
            b"{\"success\":false,\"error\":\"Unknown library snippet\"}",
        )
        .await;
        return;
    };
    let parse = crate::parse_source(snippet.source);
    // A parse with any diagnostic or no root is a library bug (the corpus is
    // maintained byte-identical to the TS and must parse clean).
    if parse.root.is_none() || !parse.diagnostics.is_empty() {
        write_response(
            socket,
            "500 Internal Server Error",
            &json_headers(),
            b"{\"success\":false,\"error\":\"Snippet is malformed (library bug)\"}",
        )
        .await;
        return;
    }
    let mut root = parse.root.expect("checked above");
    regenerate_library_ids(&mut root);
    let node = regenerator_json(&root, None);
    let payload = json!({ "success": true, "name": name, "node": node });
    write_response(
        socket,
        "200 OK",
        &json_headers(),
        serde_json::to_string(&payload).expect("json").as_bytes(),
    )
    .await;
}

/// `GET /__nova_api/assets`: the asset index (the AST-01 scan; the scheduler
/// `stale`/`refreshing` flags respond fresh — a documented divergence).
async fn api_assets_get(state: Arc<DevServerState>, socket: &mut TcpStream) {
    let Some(project_dir) = state.project_dir.clone() else {
        write_response(
            socket,
            "400 Bad Request",
            &json_headers(),
            b"{\"success\":false,\"error\":\"No project directory available\"}",
        )
        .await;
        return;
    };
    if !project_dir.exists() {
        write_response(
            socket,
            "400 Bad Request",
            &json_headers(),
            b"{\"success\":false,\"error\":\"No project directory available\"}",
        )
        .await;
        return;
    }
    let index = crate::assets::scan_assets(&project_dir);
    let unused: Vec<&String> = index.assets.iter().filter(|a| !a.used).map(|a| &a.path).collect();
    let payload = json!({
        "success": true,
        "assetsDir": index.assets_dir.clone(),
        "count": index.assets.len(),
        "unused": unused,
        "duplicates": crate::assets::duplicate_groups_json(&index),
        "stale": false,
        "refreshing": false,
        "assets": crate::assets::assets_json(&index),
    });
    write_response(
        socket,
        "200 OK",
        &json_headers(),
        serde_json::to_string(&payload).expect("json").as_bytes(),
    )
    .await;
}

/// `POST /__nova_api/assets/import`: store a base64 payload under `assets/`
/// (de-duplicating by name + content hash).
async fn api_assets_import(state: Arc<DevServerState>, socket: &mut TcpStream, body: &[u8]) {
    let Some(project_dir) = state.project_dir.clone() else {
        write_response(
            socket,
            "400 Bad Request",
            &json_headers(),
            b"{\"success\":false,\"error\":\"No project directory available\"}",
        )
        .await;
        return;
    };
    let parsed_body: Value = match serde_json::from_slice(body) {
        Ok(value) => value,
        Err(_) => {
            write_response(
                socket,
                "400 Bad Request",
                &json_headers(),
                b"{\"success\":false,\"error\":\"Malformed JSON body\"}",
            )
            .await;
            return;
        }
    };
    let name = parsed_body
        .get("name")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let data_base64 = parsed_body
        .get("dataBase64")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    if name.is_empty() || data_base64.is_empty() {
        write_response(
            socket,
            "400 Bad Request",
            &json_headers(),
            b"{\"success\":false,\"error\":\"name and dataBase64 are required\"}",
        )
        .await;
        return;
    }
    let bytes = base64_decode_lenient(data_base64);
    if bytes.is_empty() {
        write_response(
            socket,
            "400 Bad Request",
            &json_headers(),
            b"{\"success\":false,\"error\":\"decoded payload is empty\"}",
        )
        .await;
        return;
    }
    if bytes.len() > crate::assets::MAX_ASSET_UPLOAD_BYTES {
        let payload = json!({
            "success": false,
            "error": "asset exceeds the 64 MB upload limit",
        });
        write_response(
            socket,
            "413 Payload Too Large",
            &json_headers(),
            serde_json::to_string(&payload).expect("json").as_bytes(),
        )
        .await;
        return;
    }
    let subdir = parsed_body
        .get("subdir")
        .and_then(|v| v.as_str())
        .filter(|v| !v.is_empty());
    let stored = crate::assets::import_asset(&project_dir, name, &bytes, subdir);
    let _ = state.hot_reload_tx.send(json!({
        "type": "plugin-hot-reload",
        "pluginId": "assets",
        "action": "import",
        "path": stored.path,
    }));
    let payload = json!({
        "success": true,
        "created": stored.created,
        "asset": { "path": stored.path, "hash": stored.hash, "size": bytes.len() },
    });
    write_response(
        socket,
        "200 OK",
        &json_headers(),
        serde_json::to_string(&payload).expect("json").as_bytes(),
    )
    .await;
}

/// `POST /__nova_api/assets/remove`: delete an asset, refusing referenced
/// files with their referencing sources (409) and missing paths (404).
async fn api_assets_remove(state: Arc<DevServerState>, socket: &mut TcpStream, body: &[u8]) {
    let parsed_body: Value = match serde_json::from_slice(body) {
        Ok(value) => value,
        Err(_) => {
            write_response(
                socket,
                "400 Bad Request",
                &json_headers(),
                b"{\"success\":false,\"error\":\"Malformed JSON body\"}",
            )
            .await;
            return;
        }
    };
    let Some(project_dir) = state.project_dir.clone() else {
        write_response(
            socket,
            "400 Bad Request",
            &json_headers(),
            b"{\"success\":false,\"error\":\"No project directory available\"}",
        )
        .await;
        return;
    };
    let asset_path = parsed_body
        .get("path")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    if asset_path.is_empty() {
        write_response(
            socket,
            "400 Bad Request",
            &json_headers(),
            b"{\"success\":false,\"error\":\"path is required\"}",
        )
        .await;
        return;
    }
    let force = parsed_body.get("force").and_then(|v| v.as_bool()).unwrap_or(false);
    let result = crate::assets::remove_asset(&project_dir, asset_path, force);
    if !result.removed {
        if !result.referenced_by.is_empty() {
            let payload = json!({
                "success": false,
                "error": "Asset is referenced",
                "referencedBy": result.referenced_by,
            });
            write_response(
                socket,
                "409 Conflict",
                &json_headers(),
                serde_json::to_string(&payload).expect("json").as_bytes(),
            )
            .await;
        } else {
            write_response(
                socket,
                "404 Not Found",
                &json_headers(),
                b"{\"success\":false,\"error\":\"Asset not found\"}",
            )
            .await;
        }
        return;
    }
    let payload = json!({ "success": true, "removed": true });
    let _ = state.hot_reload_tx.send(json!({
        "type": "plugin-hot-reload",
        "pluginId": "assets",
        "action": "remove",
        "path": asset_path,
    }));
    write_response(
        socket,
        "200 OK",
        &json_headers(),
        serde_json::to_string(&payload).expect("json").as_bytes(),
    )
    .await;
}

/// `GET /__nova_api/media`: list files under `<project>/assets/media`.
async fn api_media_get(state: Arc<DevServerState>, socket: &mut TcpStream) {
    let payload = match state.project_dir.clone() {
        Some(project_dir) => json!({
            "success": true,
            "media": crate::media::list_media(&project_dir),
        }),
        None => json!({ "success": true, "media": [] }),
    };
    write_response(
        socket,
        "200 OK",
        &json_headers(),
        serde_json::to_string(&payload).expect("json").as_bytes(),
    )
    .await;
}

/// `POST /__nova_api/media/upload`: store a base64 payload under
/// `assets/media/` (the media slice upload surface).
async fn api_media_upload(state: Arc<DevServerState>, socket: &mut TcpStream, body: &[u8]) {
    let Some(project_dir) = state.project_dir.clone() else {
        write_response(
            socket,
            "400 Bad Request",
            &json_headers(),
            b"{\"success\":false,\"error\":\"No project directory available\"}",
        )
        .await;
        return;
    };
    let parsed_body: Value = match serde_json::from_slice(body) {
        Ok(value) => value,
        Err(_) => {
            write_response(
                socket,
                "400 Bad Request",
                &json_headers(),
                b"{\"success\":false,\"error\":\"Malformed JSON body\"}",
            )
            .await;
            return;
        }
    };
    let name = parsed_body
        .get("name")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let data_base64 = parsed_body
        .get("dataBase64")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    if name.is_empty() || data_base64.is_empty() {
        write_response(
            socket,
            "400 Bad Request",
            &json_headers(),
            b"{\"success\":false,\"error\":\"name and dataBase64 are required\"}",
        )
        .await;
        return;
    }
    let payload = crate::media::upload_media(&project_dir, name, data_base64);
    let status_line = if payload.get("success").and_then(|v| v.as_bool()).unwrap_or(false) {
        "200 OK"
    } else {
        "500 Internal Server Error"
    };
    write_response(
        socket,
        status_line,
        &json_headers(),
        serde_json::to_string(&payload).expect("json").as_bytes(),
    )
    .await;
}

/// `POST /__nova_api/fonts/add`: download a family and self-host it in
/// `assets/fonts` (the TS fonts/add flow: `downloadFontFile` ->
/// `addFontToManifest`; the manifest error wins over a good download).
async fn api_fonts_add(state: Arc<DevServerState>, socket: &mut TcpStream, body: &[u8]) {
    let Some(project_dir) = state.project_dir.clone() else {
        write_response(
            socket,
            "400 Bad Request",
            &json_headers(),
            b"{\"success\":false,\"error\":\"No project directory available\"}",
        )
        .await;
        return;
    };
    let parsed_body: Value = match serde_json::from_slice(body) {
        Ok(value) => value,
        Err(_) => {
            write_response(
                socket,
                "400 Bad Request",
                &json_headers(),
                b"{\"success\":false,\"error\":\"Malformed JSON body\"}",
            )
            .await;
            return;
        }
    };
    let family = parsed_body
        .get("family")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if family.is_empty() {
        write_response(
            socket,
            "400 Bad Request",
            &json_headers(),
            b"{\"success\":false,\"error\":\"family is required\"}",
        )
        .await;
        return;
    }
    let weight = parsed_body
        .get("weight")
        .and_then(|v| v.as_u64())
        .filter(|w| *w > 0 && *w <= u64::from(u16::MAX))
        .map(|w| w as u16);
    let downloaded = crate::fonts::download_font_file(&project_dir, &family, weight).await;
    if let Some(error) = &downloaded.error {
        let payload = json!({ "success": false, "error": error });
        write_response(
            socket,
            "400 Bad Request",
            &json_headers(),
            serde_json::to_string(&payload).expect("json").as_bytes(),
        )
        .await;
        return;
    }
    if let Err(error) =
        crate::fonts::add_font_to_manifest(&project_dir, &downloaded.family, &downloaded.source, &[weight.unwrap_or(400)])
    {
        let payload = json!({ "success": false, "error": error });
        write_response(
            socket,
            "400 Bad Request",
            &json_headers(),
            serde_json::to_string(&payload).expect("json").as_bytes(),
        )
        .await;
        return;
    }
    let fonts_list = std::fs::read_to_string(project_dir.join("nova.project.json"))
        .ok()
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
        .and_then(|manifest| manifest.get("settings").cloned())
        .and_then(|settings| settings.get("fonts").cloned())
        .unwrap_or_else(|| json!([]));
    let payload = json!({
        "success": true,
        "family": downloaded.family,
        "source": downloaded.source,
        "bytes": downloaded.bytes,
        "fonts": fonts_list,
    });
    write_response(
        socket,
        "200 OK",
        &json_headers(),
        serde_json::to_string(&payload).expect("json").as_bytes(),
    )
    .await;
}

/// `GET /__nova_api/metrics`: the named metric snapshot (the TS F-66
/// surface; the `@nova/metrics` port).
async fn api_metrics_get(state: Arc<DevServerState>, socket: &mut TcpStream) {
    let request_count = state.request_count.load(Ordering::Relaxed);
    let (assets, media) = match &state.project_dir {
        Some(project_dir) if project_dir.exists() => {
            let index = crate::assets::scan_assets(project_dir);
            let unused = index.assets.iter().filter(|a| !a.used).count();
            let media_count = crate::media::list_media(project_dir)
                .as_array()
                .map(|m| m.len() as u64)
                .unwrap_or(0);
            (Some((index.assets.len() as u64, unused as u64)), Some(media_count))
        }
        _ => (None, None),
    };
    let fonts_installed: usize = manifest_json(&state)
        .as_ref()
        .and_then(|manifest| manifest.get("settings"))
        .and_then(|settings| settings.get("fonts"))
        .and_then(|fonts| fonts.as_array())
        .map(|fonts| fonts.len())
        .unwrap_or(0);
    let payload = crate::metrics::collect_metrics(&crate::metrics::ServerMetricsSources {
        version: state.version.load(Ordering::Relaxed),
        uptime_ms: state.started_at.elapsed().as_millis() as u64,
        requests: request_count,
        assets,
        media,
        fonts_installed,
    });
    write_response(
        socket,
        "200 OK",
        &json_headers(),
        serde_json::to_string(&payload).expect("json").as_bytes(),
    )
    .await;
}

/// `GET /__nova_api/plugins`: the installed plugin packages with what they
/// declare (the TS `discoverPluginPackageNames` + `PluginHost.discover`).
async fn api_plugins_get(state: Arc<DevServerState>, socket: &mut TcpStream) {
    let plugins = state
        .project_dir
        .as_deref()
        .map(crate::plugins::discover_plugins_json)
        .unwrap_or_else(|| json!([]));
    let payload = json!({ "success": true, "plugins": plugins });
    write_response(
        socket,
        "200 OK",
        &json_headers(),
        serde_json::to_string(&payload).expect("json").as_bytes(),
    )
    .await;
}

/// `GET /__nova_api/plugin/hot-reload`: the SSE asset import/remove feed the
/// plugin ecosystem consumes (`{type, pluginId, action, path}` per event).
async fn api_plugin_hot_reload_sse(state: Arc<DevServerState>, socket: &mut TcpStream) {
    let mut rx = state.hot_reload_tx.subscribe();
    let head = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-cache\r\nConnection: keep-alive\r\n\r\n";
    if socket.write_all(head.as_bytes()).await.is_err() {
        return;
    }
    if socket.write_all(b"data: connected\n\n").await.is_err() {
        return;
    }
    loop {
        match rx.recv().await {
            Ok(event) => {
                let mut line = String::with_capacity(128);
                line.push_str("data: ");
                line.push_str(&serde_json::to_string(&event).unwrap_or_default());
                line.push_str("\n\n");
                if socket.write_all(line.as_bytes()).await.is_err() {
                    return;
                }
            }
            Err(broadcast::error::RecvError::Lagged(_)) => continue,
            Err(broadcast::error::RecvError::Closed) => return,
        }
    }
}

/// `POST /__nova_api/plugin/call`: refuse explicitly — running a plugin's
/// worker is the TS host's job; the kernel only discovers and feeds events.
async fn api_plugin_call_unsupported(state: Arc<DevServerState>, socket: &mut TcpStream) {
    let _ = state;
    write_response(
        socket,
        "501 Not Implemented",
        &json_headers(),
        b"{\"success\":false,\"error\":\"The native kernel discovers plugins and feeds hot-reload events; a plugin worker runs in the TypeScript host.\"}",
    )
    .await;
}

/// `GET /__nova_api/fonts`: the catalog families + the manifest `installed`
/// flags (the TS F-40 surface; the downloader-facing `fonts/add` is a later
/// network slice).
async fn api_fonts_get(state: Arc<DevServerState>, socket: &mut TcpStream) {
    let manifest = manifest_json(&state);
    let installed: Vec<String> = manifest
        .as_ref()
        .and_then(|m| m.get("settings"))
        .and_then(|s| s.get("fonts"))
        .and_then(|f| f.as_array())
        .map(|fonts| {
            fonts
                .iter()
                .filter_map(|font| font.get("family").and_then(|f| f.as_str()).map(str::to_string))
                .collect()
        })
        .unwrap_or_default();
    let payload = json!({
        "success": true,
        "families": crate::fonts::font_catalog_json(&installed),
    });
    write_response(
        socket,
        "200 OK",
        &json_headers(),
        serde_json::to_string(&payload).expect("json").as_bytes(),
    )
    .await;
}



/// The entry-file watcher (slice 2, the TS watcher -> `notifyUpdate`): poll
/// the entry file's (mtime, len) signature; on change re-read the source
/// into the state, bump the version and broadcast a reload to every SSE
/// client. Like the TS flow the watch itself never validates: the next page
/// GET renders the new source and either goes `fresh` or serves the last
/// good preview `stale-preview`.
pub async fn watch_entry(state: Arc<DevServerState>, path: String, poll_ms: u64) {
    let mut last_sig = file_signature(&path);
    let mut interval = tokio::time::interval(std::time::Duration::from_millis(poll_ms.max(1)));
    interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
        interval.tick().await;
        let sig = file_signature(&path);
        if sig != last_sig {
            last_sig = sig;
            if let Ok(source) = std::fs::read_to_string(&path) {
                {
                    let mut current = state.source.write().expect("source lock");
                    *current = source;
                }
                state.version.fetch_add(1, Ordering::Relaxed);
                let _ = state.reload_tx.send("reload");
            }
        }
    }
}

fn file_signature(path: &str) -> Option<(std::time::SystemTime, u64)> {
    std::fs::metadata(path)
        .ok()
        .and_then(|meta| {
            meta.modified()
                .ok()
                .map(|mtime| (mtime, meta.len()))
        })
}

#[cfg(test)]
mod tests {
    use super::*;

use tokio::io::{AsyncReadExt, AsyncWriteExt};

    const GOOD: &str = "component App { render { view { heading(level: \"3\", content: \"Hi\") text(content: \"a<b & c\") } } }";
    const GOOD_V2: &str = "component App { render { view { heading(level: \"1\", content: \"V2\") } } }";
    const BROKEN: &str = "component App { render { view { model(src=\"whatever.glb\") } } }";

    async fn start(source: &str) -> (u16, Arc<DevServerState>) {
        let state = Arc::new(DevServerState::new(source, "App.nv"));
        let port = nova_serve(state.clone(), 0).await.expect("bind");
        (port, state)
    }

    async fn request(port: u16, raw: &str) -> (String, String) {
        let mut socket = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        socket.write_all(raw.as_bytes()).await.unwrap();
        let mut buf = Vec::new();
        let _ = tokio::time::timeout(std::time::Duration::from_secs(5), socket.read_to_end(&mut buf)).await;
        let text = String::from_utf8_lossy(&buf).to_string();
        match text.split_once("\r\n\r\n") {
            Some((head, body)) => (head.to_string(), body.to_string()),
            None => (text.clone(), String::new()),
        }
    }

    async fn get(port: u16, path: &str) -> (String, String) {
        request(port, &format!("GET {} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n", path)).await
    }

    async fn post(port: u16, path: &str, body: &str) -> (String, String) {
        request(
            port,
            &format!(
                "POST {} HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: {}\r\n\r\n{}",
                path,
                body.len(),
                body
            ),
        )
        .await
    }

    #[tokio::test]
    async fn page_fresh_and_body_rendered() {
        let (port, _state) = start(GOOD).await;
        let (head, body) = get(port, "/").await;
        assert!(head.contains("200 OK"));
        assert!(head.contains("X-Nova-Status: fresh"));
        assert!(head.contains("Content-Type: text/html; charset=utf-8"));
        assert!(body.contains("<title>App.nv</title>"));
        assert!(body.contains("a&lt;b &amp; c"));
    }

    #[tokio::test]
    async fn status_endpoint_counts_version_and_requests() {
        let (port, _state) = start(GOOD).await;
        let _ = get(port, "/").await;
        let (head, body) = get(port, "/__nova_status").await;
        assert!(head.contains("200 OK"));
        assert!(head.contains("application/json"));
        assert!(body.contains("\"version\":1"));
        assert!(body.contains("\"requestsServed\":2"));
        assert!(body.contains("\"uptimeSec\""));
    }

    #[tokio::test]
    async fn export_prunes_stale_build_files_at_server_level() {
        let dir = std::env::temp_dir().join("nova-serve-export-prune");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("project");
        std::fs::write(dir.join("App.nv"), GOOD).expect("entry");
        std::fs::write(
            dir.join("nova.project.json"),
            r#"{"name":"P","entry":"App.nv","routes":{}}"#,
        )
        .expect("manifest");
        let mut config = DevServerState::new(GOOD, "App.nv");
        config.project_dir = Some(dir.clone());
        let state = Arc::new(config);
        let port = nova_serve(state, 0).await.expect("bind");

        // First export creates dist + the manifest.
        let (head1, body1) = post(port, "/__nova_api/export", "{}").await;
        assert!(head1.contains("200 OK"), "{body1}");
        assert!(body1.contains("\"success\":true"), "{body1}");
        let dist = dir.join("dist");
        assert!(dist.join("index.html").exists());

        // A stale artifact the next build must prune.
        let stale = dist.join("assets").join("nova.deadbeef.js");
        std::fs::create_dir_all(stale.parent().unwrap()).expect("assets dir");
        std::fs::write(&stale, "stale").expect("stale");
        std::fs::write(
            dist.join("nova.manifest.json"),
            r#"{"version":1,"entry":"index.html","files":[{"path":"index.html","hash":"x","bytes":1,"kind":"entry"},{"path":"assets/nova.deadbeef.js","hash":"x","bytes":5,"kind":"runtime"}]}"#,
        )
        .expect("manifest");

        let (_head, body2) = post(port, "/__nova_api/export", "{\"minify\":false}").await;
        assert!(body2.contains("\"success\":true"), "{body2}");
        assert!(!stale.exists(), "the stale hashed chunk was not pruned");
        let _ = std::fs::remove_dir_all(&dir);
    }


    #[tokio::test]
    async fn unknown_api_route_is_404_json() {
        let (port, _state) = start(GOOD).await;
        let (head, body) = get(port, "/__nova_api/nope").await;
        assert!(head.contains("404"));        assert!(body.contains("API endpoint"));
    }

    #[tokio::test]
    async fn reload_updates_source_version_and_page() {
        let (port, _state) = start(GOOD).await;
        let (head, _body) = post(port, "/__nova_api/reload", BROKEN).await;
        assert!(head.contains("400"));
        let (head, body) = post(port, "/__nova_api/reload", GOOD_V2).await;
        assert!(head.contains("200 OK"));
        assert!(body.contains("\"version\":2"));
        let (_head, body) = get(port, "/").await;
        assert!(body.contains("V2"));
        assert!(!body.contains("Hi"));
    }

    #[tokio::test]
    async fn stale_preview_after_render_failure() {
        let (port, state) = start(GOOD).await;
        // A first preview warms the last-good cache.
        let (head, _body) = get(port, "/").await;
        assert!(head.contains("X-Nova-Status: fresh"));
        // Slice-1 semantics: a broken source is REJECTED by the reload API
        // (it never becomes current), so `stale-preview` is reached through
        // the external-edit path the watcher (slice 2) drives â€” simulated
        // here by writing the source directly into the state.
        {
            let mut source = state.source.write().expect("source lock");
            *source = BROKEN.to_string();
        }
        let (head, body) = get(port, "/").await;
        assert!(head.contains("X-Nova-Status: stale-preview"));
        assert!(body.contains("<title>App.nv</title>"));
        // No previous preview -> the TS diagnostics page.
        let (port2, state2) = start("\u{0}not a component").await;
        let _ = state2; // the noise source never rendered a page
        let (head2, body2) = get(port2, "/").await;
        assert!(head2.contains("X-Nova-Status: error"));
        assert!(body2.contains("Nova Build Diagnostics"));
    }

    #[tokio::test]
    async fn sse_connects_and_reloads() {
        let (port, _state) = start(GOOD).await;
        let mut sse = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        sse.write_all(b"GET /__nova_live HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n")
            .await
            .unwrap();
        let mut buf = vec![0u8; 256];
        let n = tokio::time::timeout(std::time::Duration::from_secs(5), sse.read(&mut buf))
            .await
            .expect("connect frame")
            .expect("read");
        let connected = String::from_utf8_lossy(&buf[..n]).to_string();
        assert!(connected.contains("text/event-stream"));
        assert!(connected.contains("data: connected"));
        // A successful reload broadcasts to every subscribed client.
        let _ = post(port, "/__nova_api/reload", GOOD_V2).await;
        let mut buf2 = vec![0u8; 256];
        let n2 = tokio::time::timeout(std::time::Duration::from_secs(5), sse.read(&mut buf2))
            .await
            .expect("reload frame")
            .expect("read");
        assert!(String::from_utf8_lossy(&buf2[..n2]).contains("data: reload"));
    }

    #[tokio::test]
    async fn watcher_applies_disk_edits_and_stale_previews() {
        let dir = std::env::temp_dir().join(format!(
            "nova-watch-test-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .expect("clock")
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).expect("temp dir");
        let entry_path = dir.join("App.nv");
        std::fs::write(&entry_path, GOOD).expect("seed");
        let path = entry_path.to_string_lossy().to_string();
        let state = Arc::new(DevServerState::new(GOOD, "App.nv"));
        tokio::spawn(watch_entry(state.clone(), path.clone(), 10));        let port = nova_serve(state.clone(), 0).await.expect("bind");
        // The first preview warms the cache from the good source.
        let (head, _body) = get(port, "/").await;
        assert!(head.contains("X-Nova-Status: fresh"));

        // An external edit changes the disk content; the watcher applies it.
        // mtime granularity can swallow a fast rewrite, so pin the signature
        // change with a wait between writes.
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        std::fs::write(&entry_path, GOOD_V2).expect("edit");
        let mut bumped = false;
        for _ in 0..100 {
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            if state.version.load(Ordering::Relaxed) >= 2 {
                bumped = true;
                break;
            }
        }
        assert!(bumped, "the watcher did not pick up the edit");
        let (_head, body) = get(port, "/").await;
        assert!(body.contains("V2"));

        // A broken edit bumps the version but keeps the last good preview.
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        std::fs::write(&entry_path, BROKEN).expect("edit");
        let mut bumped2 = false;
        for _ in 0..100 {
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            if state.version.load(Ordering::Relaxed) >= 3 {
                bumped2 = true;
                break;
            }
        }
        assert!(bumped2, "the watcher did not pick up the broken edit");
        let (head2, body2) = get(port, "/").await;
        assert!(head2.contains("X-Nova-Status: stale-preview"));
        assert!(body2.contains("<title>App.nv</title>"));
        // No temp litter.
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn manifest_routes_render_their_own_files() {
        let dir = std::env::temp_dir();
        let about_path = dir.join("nova-serve-test-About.nv");
        std::fs::write(&about_path, "component About { render { view { heading(level: \"2\", content: \"About page\") } } }")
            .expect("write about");
        let mut config = DevServerState::new(GOOD, "App.nv");
        config.routes = std::sync::RwLock::new(vec![(
            "/about".to_string(),
            about_path.to_string_lossy().to_string(),
        )]);
        let state = Arc::new(config);
        let port = nova_serve(state, 0).await.expect("bind");
        let (head, body) = get(port, "/about").await;
        assert!(head.contains("X-Nova-Status: fresh"));
        assert!(body.contains("About page"));
        // Unmatched paths keep the standalone-entry semantics.
        let (_head, body2) = get(port, "/somewhere-else").await;
        assert!(body2.contains("<title>App.nv</title>"));
        let _ = std::fs::remove_file(&about_path);
    }

    #[tokio::test]
    async fn assets_serve_from_the_project_dir() {
        let dir = std::env::temp_dir().join("nova-serve-assets-test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("assets/sub")).expect("assets dir");
        std::fs::write(dir.join("assets/logo.png"), b"\x89PNG\r\n\x1a\n").expect("png");
        std::fs::write(dir.join("assets/sub/app.css"), b"body{}").expect("css");
        let mut config = DevServerState::new(GOOD, "App.nv");
        config.project_dir = Some(dir.clone());
        let state = Arc::new(config);
        let port = nova_serve(state, 0).await.expect("bind");
        let (head, body) = get(port, "/assets/logo.png").await;
        assert!(head.contains("200 OK"));
        assert!(head.contains("image/png"));
        assert!(!body.is_empty());
        let (head, _body) = get(port, "/assets/sub/app.css").await;
        assert!(head.contains("text/css"));
        // Traversal is refused.
        let (head, _body) = get(port, "/assets/../secrets.txt").await;
        assert!(head.contains("403") || head.contains("404"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn analyze_reports_kernel_diagnostics() {
        let (port, _state) = start(GOOD).await;
        let body_text = r#"{"text":"component App { render { view { } } }","uri":"App.nv"}"#;
        let (head, body) = post(port, "/__nova_api/analyze", body_text).await;
        assert!(head.contains("200 OK"));
        assert!(body.contains("\"success\":true"));
        assert!(body.contains("\"componentName\""));
        // The TS contract: malformed body 400, missing text 400, oversize 413.
        let (head, _body) = post(port, "/__nova_api/analyze", "not json").await;
        assert!(head.contains("400"));
        let (head, body) = post(port, "/__nova_api/analyze", r#"{"uri":"a.nv"}"#).await;
        assert!(head.contains("400"));
        assert!(body.contains("'text' must be a string"));
        let big = format!("{{\"text\":\"{}\"}}", "x".repeat(2_000_001));
        let (head, body) = post(port, "/__nova_api/analyze", &big).await;
        assert!(head.contains("413"));
        assert!(body.contains("Document too large"));
    }
}
