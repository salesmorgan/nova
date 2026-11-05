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

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::Instant;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::broadcast;

use crate::render::{html_body_for_document, ResponsiveRegistry};
use crate::generated_runtime::{
    ACTION_DISPATCHER_SCRIPT, ANALYTICS_RUNTIME_SCRIPT, AUTH_RUNTIME_SCRIPT, DIALOG_RUNTIME_SCRIPT,
    FLAG_RUNTIME_SCRIPT, ISLANDS_RUNTIME_SCRIPT, LIVE_RELOAD_SCRIPT, REACTIVITY_RUNTIME_BODY,
    REPLAY_RUNTIME_SCRIPT, STUDIO_BRIDGE_SCRIPT,
};
use serde_json::Value;

pub const RELOAD_CHANNEL_CAPACITY: usize = 16;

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
    /// Slice 3: manifest routes (the `nova.toml` `routes` map): preview path
    /// key -> `.nv` file, read fresh from disk on every request like the TS
    /// route flow. Empty -> the TS standalone-entry semantics (every GET
    /// previews the entry source).
    pub routes: Vec<(String, String)>,
    /// Slice 3: the project directory `/assets/**` serves `<project>/assets`.
    pub project_dir: Option<PathBuf>,
    /// The shared manifest stores (`manifest.stores`): value stores keep
    /// their initial value; load stores keep the {loading, data, error} shape.
    /// None -> no reactivity runtime (like the TS standalone without stores).
    pub stores: Option<Value>,
}

impl DevServerState {
    pub fn new(source: &str, title: &str) -> Self {
        let (reload_tx, _reload_rx_dropped) = broadcast::channel(RELOAD_CHANNEL_CAPACITY);
        Self {
            source: RwLock::new(source.to_string()),
            version: AtomicU64::new(1),
            last_good: Mutex::new(None),
            request_count: AtomicU64::new(0),
            started_at: Instant::now(),
            title: title.to_string(),
            reload_tx,
            routes: Vec::new(),
            project_dir: None,
            stores: None,
        }
    }
}

/// Render the entry source with the kernel's own parser + emitter, wrapped in
/// the complete `compileToHtml` document shell (the slice-4 wrap).
fn render_entry(state: &DevServerState) -> Result<String, ()> {
    let source = state.source.read().expect("source lock").clone();
    let scope = document_render_scope(state.stores.as_ref(), None);
    let (body, registry) = html_body_for_document(&source, &scope, None, true).map_err(|_| ())?;
    let reactivity = ReactivityInputs { stores: state.stores.as_ref(), ..Default::default() };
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
            let path = full_path.split('?').next().unwrap_or("/").to_string();
            let body = buf[headers_end..].to_vec();
            return Some(ParsedRequest { method, path, body });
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
    vec![("Content-Type", "application/json; charset=utf-8")]
}

fn preview_headers(status_label: &'static str) -> Vec<(&'static str, &'static str)> {
    vec![
        ("Content-Type", "text/html; charset=utf-8"),
        ("X-Nova-Status", status_label),
        ("X-Content-Type-Options", "nosniff"),
        ("Referrer-Policy", "same-origin"),
    ]
}

/// The request router (the TS request handler's standalone-entry slice).
async fn handle_request(state: Arc<DevServerState>, socket: &mut TcpStream) {
    let Some(req) = read_request(socket).await else { return };
    state.request_count.fetch_add(1, Ordering::Relaxed);
    let decoded_path = percent_decode(&req.path);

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

    if req.method == "POST" && decoded_path == "/__nova_api/reload" {
        apply_reload(state, socket, &req.body).await;
        return;
    }

    // Slice 3: the Studio analysis endpoint (kernel diagnostics over one document).
    if req.method == "POST" && decoded_path == "/__nova_api/analyze" {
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
    let candidate = {
        let reactivity = ReactivityInputs { stores: state.stores.as_ref(), ..Default::default() };
        html_body_for_document(&new_source, &document_render_scope(state.stores.as_ref(), None), None, true).map(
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
    let scope = document_render_scope(state.stores.as_ref(), None);
    let (body, registry) = html_body_for_document(&source, &scope, None, true).map_err(|_| ())?;
    let reactivity = ReactivityInputs { stores: state.stores.as_ref(), ..Default::default() };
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
    async fn unknown_api_route_is_404_json() {
        let (port, _state) = start(GOOD).await;
        let (head, body) = get(port, "/__nova_api/nope").await;
        assert!(head.contains("404"));
        assert!(body.contains("API endpoint"));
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
        config.routes = vec![(
            "/about".to_string(),
            about_path.to_string_lossy().to_string(),
        )];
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
