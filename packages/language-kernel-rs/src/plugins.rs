//! The plugin surface (the TS `discoverPluginPackageNames` +
//! `PluginHost.discover` port, discovery only).
//!
//! A plugin is a package under `<project>/node_modules` that ships a
//! `nova.plugin.json`. The kernel lists what the packages declare; running a
//! plugin's worker is the TS host's job, so the kernel answers the discovery
//! surface and the hot-reload event feed.

use serde_json::{json, Value};
use std::path::Path;

/// Auto-discovers the installed plugin packages of a project: the top-level
/// `node_modules` entries and one `@scope` level deep. Sorted, deduplicated.
pub fn discover_plugin_package_names(project_dir: &Path) -> Vec<String> {
    let mut names: Vec<String> = Vec::new();
    let node_modules = project_dir.join("node_modules");
    let read = match std::fs::read_dir(&node_modules) {
        Ok(read) => read,
        Err(_) => return names,
    };
    for entry in read.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if name.starts_with('.') {
            continue;
        }
        let is_dir = entry.path().is_dir();
        if !is_dir {
            continue;
        }
        if name.starts_with('@') {
            let scope_dir = node_modules.join(&name);
            if let Ok(sub) = std::fs::read_dir(&scope_dir) {
                for inner in sub.flatten() {
                    let sub_name = inner.file_name().to_string_lossy().to_string();
                    if inner.path().is_dir() && scope_dir.join(&sub_name).join("nova.plugin.json").exists() {
                        names.push(format!("{name}/{sub_name}"));
                    }
                }
            }
        } else if node_modules.join(&name).join("nova.plugin.json").exists() {
            names.push(name);
        }
    }
    names.sort();
    names.dedup();
    names
}

/// The discovered plugins with what they declare (the TS `PluginHost.discover` shape).
pub fn discover_plugins_json(project_dir: &Path) -> Value {
    let plugins: Vec<Value> = discover_plugin_package_names(project_dir)
        .into_iter()
        .filter_map(|name| {
            let manifest_path = project_dir
                .join("node_modules")
                .join(name.replace('/', std::path::MAIN_SEPARATOR_STR))
                .join("nova.plugin.json");
            let raw = std::fs::read_to_string(&manifest_path).ok()?;
            let manifest: Value = serde_json::from_str(&raw).ok()?;
            let capabilities = manifest.get("capabilities").cloned().unwrap_or_else(|| json!({}));
            let declared = json!({
                "fs": capabilities.get("fs").cloned().filter(|v| v.is_array()).unwrap_or_else(|| json!([])),
                "network": capabilities.get("network").cloned().filter(|v| v.is_array()).unwrap_or_else(|| json!([])),
            });
            Some(json!({
                "name": name,
                "declared": declared,
                "apiVersion": manifest.get("apiVersion").cloned().unwrap_or_else(|| json!(1)),
            }))
        })
        .collect();
    json!(plugins)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn temp_project(tag: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("nova-plugins-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("node_modules")).unwrap();
        dir
    }

    #[test]
    fn discovers_top_level_and_scoped_plugins_sorted() {
        let dir = temp_project("disc");
        let top = dir.join("node_modules").join("helper-plugin");
        std::fs::create_dir_all(&top).unwrap();
        std::fs::write(
            top.join("nova.plugin.json"),
            json!({ "entry": "worker.js", "apiVersion": 1, "capabilities": { "fs": ["src/index.nv"] } }).to_string(),
        )
        .unwrap();
        let scoped = dir.join("node_modules").join("@acme").join("scoped-plugin");
        std::fs::create_dir_all(&scoped).unwrap();
        std::fs::write(scoped.join("nova.plugin.json"), json!({ "entry": "worker.js" }).to_string()).unwrap();
        let plain = dir.join("node_modules").join("plain-package");
        std::fs::create_dir_all(&plain).unwrap();

        assert_eq!(
            discover_plugin_package_names(&dir),
            vec!["@acme/scoped-plugin".to_string(), "helper-plugin".to_string()]
        );

        let plugins = discover_plugins_json(&dir);
        let list = plugins.as_array().unwrap();
        assert_eq!(list.len(), 2);
        assert_eq!(list[1]["name"], json!("helper-plugin"));
        assert_eq!(list[1]["declared"]["fs"], json!(["src/index.nv"]));
        assert_eq!(list[1]["declared"]["network"], json!([]));
        assert_eq!(list[1]["apiVersion"], json!(1));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn answers_empty_without_node_modules() {
        let dir = temp_project("empty");
        assert!(discover_plugin_package_names(&dir).is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
