//! The server metrics snapshot (the TS `@nova/metrics` port).
//!
//! Produces the flat, named `entries` array the TS `GET /__nova_api/metrics`
//! endpoint serves, so a consumer sees the same names from both servers.

use serde_json::{json, Value};

/// The canonical entry names (the TS `ServerMetricNames`).
pub mod names {
    pub const VERSION: &str = "server.version";
    pub const UPTIME: &str = "server.uptime";
    pub const REQUESTS: &str = "server.requests";
    pub const ASSETS_COUNT: &str = "assets.count";
    pub const ASSETS_UNUSED: &str = "assets.unused";
    pub const MEDIA_COUNT: &str = "media.count";
    pub const FONTS_COUNT: &str = "fonts.count";
    pub const DIAGNOSTICS_COUNT: &str = "diagnostics.count";
}

/// The current wall clock in milliseconds (the TS `getTimestamp`).
pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// The live sources a server metrics snapshot is built from.
pub struct ServerMetricsSources {
    /// The page revision the server serves (the TS `currentVersion`).
    pub version: u64,
    /// How long the server has been up, in milliseconds.
    pub uptime_ms: u64,
    /// HTTP requests served since startup.
    pub requests: u64,
    /// The project's asset index counts (`count`, `unused`), when a project is in play.
    pub assets: Option<(u64, u64)>,
    /// The media files under `assets/media`, when a project is in play.
    pub media: Option<u64>,
    /// The manifest's installed font families.
    pub fonts_installed: usize,
}

/// Collects the server metrics snapshot (the TS `collectServerMetrics`).
pub fn collect_metrics(sources: &ServerMetricsSources) -> Value {
    let timestamp = now_ms();
    let mut entries: Vec<Value> = Vec::new();
    let mut push = |name: &str, value: Value, unit: Option<&str>| {
        let mut entry = json!({ "name": name, "value": value, "timestamp": timestamp });
        if let Some(unit) = unit {
            entry["unit"] = json!(unit);
        }
        entries.push(entry);
    };

    push(names::VERSION, json!(sources.version), None);
    push(names::UPTIME, json!(sources.uptime_ms), Some("ms"));
    push(names::REQUESTS, json!(sources.requests), Some("count"));
    if let Some((count, unused)) = sources.assets {
        push(names::ASSETS_COUNT, json!(count), Some("count"));
        push(names::ASSETS_UNUSED, json!(unused), Some("count"));
    }
    if let Some(count) = sources.media {
        push(names::MEDIA_COUNT, json!(count), Some("count"));
    }
    push(names::FONTS_COUNT, json!(sources.fonts_installed), Some("count"));

    json!({ "entries": entries, "timestamp": timestamp })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn collects_the_full_snapshot() {
        let snapshot = collect_metrics(&ServerMetricsSources {
            version: 3,
            uptime_ms: 1234,
            requests: 10,
            assets: Some((3, 1)),
            media: Some(2),
            fonts_installed: 4,
        });
        let entries = snapshot["entries"].as_array().unwrap();
        let by_name = |name: &str| {
            entries
                .iter()
                .find(|e| e["name"].as_str() == Some(name))
                .unwrap_or(&json!(null))
                .clone()
        };
        assert_eq!(entries.len(), 7);
        assert_eq!(by_name(names::VERSION)["value"], json!(3));
        assert_eq!(by_name(names::UPTIME)["value"], json!(1234));
        assert_eq!(by_name(names::UPTIME)["unit"], json!("ms"));
        assert_eq!(by_name(names::REQUESTS)["value"], json!(10));
        assert_eq!(by_name(names::ASSETS_COUNT)["value"], json!(3));
        assert_eq!(by_name(names::ASSETS_UNUSED)["value"], json!(1));
        assert_eq!(by_name(names::MEDIA_COUNT)["value"], json!(2));
        assert_eq!(by_name(names::FONTS_COUNT)["value"], json!(4));
        assert_eq!(snapshot["timestamp"], by_name(names::VERSION)["timestamp"]);
    }

    #[test]
    fn omits_the_optional_sections() {
        let snapshot = collect_metrics(&ServerMetricsSources {
            version: 1,
            uptime_ms: 0,
            requests: 0,
            assets: None,
            media: None,
            fonts_installed: 0,
        });
        assert_eq!(snapshot["entries"].as_array().unwrap().len(), 4);
    }
}
