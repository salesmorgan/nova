//! The parity CLI: reads a `.nv` source on stdin and prints either the Rust
//! tokenizer's tokens (`tokenize` mode) or the parser's result (`parse`
//! mode) as one JSON document - the TS-shaped subset `tests/parity.test.ts`
//! compares against the TypeScript kernel. The napi addon (`--features
//! addon`) exposes the same wire format through `@nova/language-kernel-rs`.

use std::collections::BTreeMap;
use std::io::Read;

use nova_language_kernel::{
    attr_value_to_value, is_component_tag, parse_source, render_source_html_runtime, tokens_to_json_string,
    ComponentResolution, ComponentResolver, Scope, Tokenizer,
};

use serde_json::Value;

fn main() {
    let mode = std::env::args().nth(1).unwrap_or_else(|| "tokenize".into());
    let mut source = String::new();
    std::io::stdin().read_to_string(&mut source).expect("read stdin");
    match mode.as_str() {
        "parse" => {
            let result = parse_source(&source);
            println!("{}", serde_json::to_string(&result.to_json()).expect("serialize"));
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
        _ => {
            let tokens = Tokenizer::new(&source).tokenize();
            println!("{}", tokens_to_json_string(&tokens));
        }
    }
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
