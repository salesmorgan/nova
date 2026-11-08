//! The parity CLI: reads a `.nv` source on stdin and prints either the Rust
//! tokenizer's tokens (`tokenize` mode) or the parser's result (`parse`
//! mode) as one JSON document - the TS-shaped subset `tests/parity.test.ts`
//! compares against the TypeScript kernel. The napi addon (`--features
//! addon`) exposes the same wire format through `@nova/language-kernel-rs`.

use std::collections::BTreeMap;
use std::io::Read;

use std::path::PathBuf;

use nova_language_kernel::{
    attr_value_to_value, compose_document, html_body_for_document, is_component_tag, parse_source,
    render_source_html_runtime, tokens_to_json_string, ComponentResolution, ComponentResolver,
    DevServerState, nova_serve, Scope, Tokenizer,
};

use serde_json::Value;

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let mode = args.get(1).map(|s| s.as_str()).unwrap_or("tokenize");
    let rest: Vec<String> = if args.len() > 2 { args[2..].to_vec() } else { Vec::new() };
    match mode {
        "serve" => serve_mode(&rest),
        _ => cli_mode(mode, &rest),
    }
}

fn cli_mode(mode: &str, _rest: &[String]) {
    let mut source = String::new();
    std::io::stdin().read_to_string(&mut source).expect("read stdin");
    match mode {
        "parse" => {
            let result = parse_source(&source);
            println!("{}", serde_json::to_string(&result.to_json()).expect("serialize"));
        }
        "print" => {
            // The serializer differential wire: the `.nv` source, a `\n\n\n`
            // marker, then optional JSON override {componentName}. The
            // component name/props/state come from the parsed header.
            let (nv, options_raw) = match source.split_once("\n\n\n") {
                Some((a, b)) => (a.to_string(), b.to_string()),
                None => (source.clone(), "{}".to_string()),
            };
            let options: Value =
                serde_json::from_str(options_raw.trim()).unwrap_or(serde_json::json!({}));
            let result = parse_source(&nv);
            match result.root {
                Some(root) => {
                    let component_name = options
                        .get("componentName")
                        .and_then(|v| v.as_str())
                        .map(|s| s.to_string())
                        .or(result.component_name)
                        .unwrap_or_else(|| "App".to_string());
                    let printed = nova_language_kernel::print_nova_component(
                        &component_name,
                        &root,
                        Some(&result.props),
                        Some(&result.state),
                    );
                    println!(
                        "{{\"ok\":true,\"printed\":{}}}",
                        serde_json::to_string(&printed).expect("serialize")
                    );
                }
                None => {
                    println!("{{\"ok\":false,\"kind\":\"no-root\"}}");
                }
            }
        }
        "render" => {
            // Wire: the `.nv` source, then a `\n\n\n` marker, then an optional
            // document. A plain JSON object is the scope (insertion-ordered);
            // `{"scope": {...}, "components": {Tag: nvSource}}` also installs a
            // component registry: each registered tag is resolved from its
            // `.nv` source (prop defaults from the component header).
            let (nv, scope, resolver) = split_scope(&source);
            match render_source_html_runtime(&nv, &scope, resolver) {
                Ok(html) => println!(
                    "{{\"ok\":true,\"html\":{}}}",
                    serde_json::to_string(&html).expect("serialize")
                ),
                Err((kind, why)) => println!(
                    "{{\"ok\":false,\"kind\":{}}}",
                    serde_json::to_string(&format!("{kind}:{why}")).expect("serialize")
                ),
            };
        }
        "document" => {
            // The `compileToHtml` differential wire: the `.nv` source, a
            // `\n\n\n` marker, then JSON
            // `{"title": str, "enableLiveReload": bool, "enableStudioBridge": bool}`.
            // Prints the full document body ("doc") as JSON.
            let (nv, doc_options_raw) = match source.split_once("\n\n\n") {
                Some((a, b)) => (a.to_string(), b.to_string()),
                None => (source.clone(), "{}".to_string()),
            };
            let trimmed = doc_options_raw.trim().to_string();
            let payload = if trimmed.is_empty() { "{}".to_string() } else { trimmed };
            let options: Value = serde_json::from_str(&payload).unwrap_or(serde_json::json!({}));
            let title = options.get("title").and_then(|v| v.as_str()).unwrap_or("Nova App").to_string();
            let title = nova_language_kernel::escape_html(&title);
            let live = options.get("enableLiveReload").and_then(|v| v.as_bool()).unwrap_or(false);
            let studio = options.get("enableStudioBridge").and_then(|v| v.as_bool()).unwrap_or(false);
            let react = nova_language_kernel::ReactivityInputs {
                enable: options.get("enableReactivity").and_then(|v| v.as_bool()).unwrap_or(false),
                stores: options.get("stores"),
                state: options.get("state"),
                contract: options.get("contract"),
                realtime: options.get("realtime"),
                loads: options.get("loads"),
            };
            // TS `compileToHtml` renders with mergeScope(stores, state):
            // the store initial values are in scope for every component and
            // the state blob wins on collision, so the doc fixtures that
            // trigger reactivity render their interpolations too. The
            // kernel object map preserves insertion order (serde_json
            // preserve_order), mirroring the TS renderer's scope.
            let scope = nova_language_kernel::document_render_scope(
                options.get("stores"),
                options.get("state"),
            );
            match html_body_for_document(&nv, &scope, None, studio) {
                Ok((body, registry)) => {
                    let doc = compose_document(&title, &body, live, studio, &registry, &react);
                    println!(
                        "{{\"ok\":true,\"doc\":{}}}",
                        serde_json::to_string(&doc).expect("serialize")
                    );
                }
                Err((kind, why)) => println!(
                    "{{\"ok\":false,\"kind\":{}}}",
                    serde_json::to_string(&format!("{kind}:{why}")).expect("serialize")
                ),
            };
        }
        _ => {
            let tokens = Tokenizer::new(&source).tokenize();
            println!("{}", tokens_to_json_string(&tokens));
        }
    }
}

/// `nova-language-kernel.exe serve <entry.nv> --port 8000`: the native dev
/// server (slice 1). The entry source loads at startup; `GET /` previews,
/// `/__nova_live` is the SSE reload channel and `POST /__nova_api/reload`
/// applies new source (the file watcher is slice 2).
fn serve_mode(rest: &[String]) {
    let entry = match rest.iter().find(|a| !a.starts_with("--")) {
        Some(path) => path.clone(),
        None => {
            eprintln!("usage: nova-language-kernel serve <entry.nv> [--port N]");
            std::process::exit(2);
        }
    };
    let port = rest
        .iter()
        .zip(rest.iter().skip(1))
        .find(|(a, _)| a.as_str() == "--port")
        .and_then(|(_, v)| v.parse::<u16>().ok())
        .unwrap_or(8717);
    let source = match std::fs::read_to_string(&entry) {
        Ok(s) => s,
        Err(err) => {
            eprintln!("Entry file not readable: {}: {}", entry, err);
            std::process::exit(1);
        }
    };

    let title = std::path::Path::new(&entry)
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| "Nova App".to_string())
        .to_string();
    let state = DevServerState::new(&source, &title);
    // Slice 3: `--route /path=File.nv` (repeatable) and `--project dir`
    // (the /assets/** root).
    let mut i = 0;
    let mut state = state;
    while i < rest.len() {
        match rest[i].as_str() {
            "--route" => {
                let value = rest.get(i + 1);
                i += 2;
                if let Some(v) = value {
                    if let Some((path, file)) = v.split_once('=') {
                        state.routes.write().expect("routes lock").push((path.to_string(), file.to_string()));
                    }
                }
            }
            "--project" => {
                let dir = rest.get(i + 1).cloned().unwrap_or_default();
                i += 2;
                state.project_dir = Some(PathBuf::from(dir));
            }
            "--name" => {
                state.app_name = rest.get(i + 1).cloned().unwrap_or_default();
                i += 2;
            }
            "--studio-gate" => {
                state.capability_gating = true;
                i += 1;
            }
            "--gate-reads" => {
                state.capability_gating = true;
                state.capability_gate_reads = true;
                i += 1;
            }
            "--stores" | "--state" | "--contract" | "--realtime" | "--loads" => {
                let flag = rest.get(i).cloned().unwrap_or_default();
                let file = rest.get(i + 1).cloned().unwrap_or_default();
                i += 2;
                match std::fs::read_to_string(&file) {
                    Ok(text) => match serde_json::from_str::<serde_json::Value>(&text) {
                        Ok(value) => match flag.as_str() {
                            "--stores" => state.stores = Some(value),
                            "--state" => state.state = Some(value),
                            "--contract" => state.contract = Some(value),
                            "--realtime" => state.realtime = Some(value),
                            _ => state.loads = Some(value),
                        },
                        Err(err) => {
                            eprintln!("{} option is not valid JSON: {}: {}", flag, file, err);
                            std::process::exit(1);
                        }
                    },
                    Err(err) => {
                        eprintln!("{} option file not readable: {}: {}", flag, file, err);
                        std::process::exit(1);
                    }
                }
            }
            _ => i += 1,
        }
    }
    // The Studio inputs: the env file basename (`path.basename(argv[0])`) plus
    // the app identity (`manifest.name` overrides, else the entry component
    // name the parser reports, else "Nova App"); the manifest name comes from
    // `nova.project.json` when a project directory is in play.
    state.entry_path = Some(entry.clone());
    let entry_name = std::path::Path::new(&entry)
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| "App.nv".to_string());
    state.entry_name = entry_name.clone();
    let mut name_resolved = state.app_name != "Nova App";
    if let Some(project_dir) = &state.project_dir {
        let manifest_path = project_dir.join("nova.project.json");
        if let Ok(raw) = std::fs::read_to_string(&manifest_path) {
            if let Ok(manifest) = serde_json::from_str::<serde_json::Value>(&raw) {
                if let Some(manifest_name) = manifest.get("name").and_then(|v| v.as_str()) {
                    state.app_name = manifest_name.to_string();
                    name_resolved = true;
                }
                if let Some(manifest_stores) = manifest.get("stores") {
                    state.stores = Some(manifest_stores.clone());
                }
                // The manifest routes join the preview/route table (the TS
                // routes GET merges `manifest.routes` exactly this way).
                if let Some(manifest_routes) = manifest.get("routes").and_then(|v| v.as_object()) {
                    let mut table = state.routes.write().expect("routes lock");
                    for (path, file) in manifest_routes {
                        if let Some(file) = file.as_str() {
                            table.push((path.clone(), file.to_string()));
                        }
                    }
                }
            }
        }
    }
    if !name_resolved {
        state.app_name = nova_language_kernel::parse_source(&source)
            .component_name
            .filter(|name| !name.is_empty())
            .unwrap_or_else(|| state.title.trim_end_matches(".nv").trim_end_matches(".NV").to_string());
    }
    let state = std::sync::Arc::new(state);
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("tokio runtime");
    runtime.block_on(async move {
        match nova_serve(state.clone(), port).await {
            Ok(bound) => {
                println!("Nova dev server (native kernel) on http://127.0.0.1:{} (Ctrl+C to stop)", bound);
                tokio::spawn(nova_language_kernel::watch_entry(state, entry.clone(), 300));
                let _ = tokio::signal::ctrl_c().await;
                std::process::exit(0);
            }
            Err(err) => {
                eprintln!("Bind failed: {}", err);
                std::process::exit(1);
            }
        }
    });
}

/// Split the render input into the source, the scope and the runtime (the
/// optional component registry).
fn split_scope(input: &str) -> (String, Scope, Option<ComponentResolver>) {
    let (nv, rest) = match input.split_once("\n\n\n") {
        Some((a, b)) => (a.to_string(), b.to_string()),
        None => (input.to_string(), String::new()),
    };
    let mut scope = Scope::new();
    let mut resolver: Option<ComponentResolver> = None;
    if let Ok(doc) = serde_json::from_str::<serde_json::Value>(rest.trim()) {
        let has_components = doc
            .as_object()
            .map(|m| m.contains_key("components"))
            .unwrap_or(false);
        if has_components {
            let mut registry: BTreeMap<String, String> = BTreeMap::new();
            if let Some(Value::Object(components)) = doc.get("components") {
                for (tag, spec) in components {
                    if is_component_tag(tag) {
                        let src = match spec {
                            Value::String(s) => Some(s.clone()),
                            _ => spec.get("source").and_then(|s| s.as_str()).map(|s| s.to_string()),
                        };
                        if let Some(src) = src {
                            registry.insert(tag.clone(), src);
                        }
                    }
                }
            }
            if let Some(Value::Object(sc)) = doc.get("scope") {
                scope = sc.into_iter().map(|(k, v)| (k.clone(), v.clone())).collect();
            }
            resolver = Some(Box::new(move |tag, _instantiation| {
                let source = registry.get(tag)?;
                let parsed = parse_source(source);
                let root = parsed.root?;
                let props: Scope = parsed
                    .props
                    .iter()
                    .filter_map(|p| {
                        p.default_value
                            .as_ref()
                            .map(|v| (p.name.clone(), attr_value_to_value(v)))
                    })
                    .collect();
                Some(ComponentResolution {
                    root,
                    props: Some(props),
                    slots: None,
                })
            }));
        } else if let Value::Object(m) = doc {
            scope = m.into_iter().collect();
        }
    }
    (nv, scope, resolver)
}
