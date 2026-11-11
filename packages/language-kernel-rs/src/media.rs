//! Media slice: list media files in the project's assets/media directory.
//! Provides the data for GET /__nova_api/media.

use std::path::Path;
use serde_json::json;

use base64::Engine as _;

/// List media files in the project's assets/media directory.
/// Returns a JSON array of { name, size, kind }.
pub fn list_media(project_dir: &std::path::Path) -> serde_json::Value {
    let media_dir = project_dir.join("assets").join("media");
    if !media_dir.exists() {
        return json!([]);
    }
    let mut entries = Vec::new();
    if let Ok(read_dir) = std::fs::read_dir(&media_dir) {
        for entry in read_dir.flatten() {
            let path = entry.path();
            if path.is_file() {
                let name = path.file_name().unwrap_or_default().to_string_lossy().to_string();
                let size = path.metadata().map(|m| m.len()).unwrap_or(0);
                entries.push(json!({ "name": name, "size": size, "kind": "media" }));
            }
        }
    }
    json!(entries)
}

/// Upload a base‑64‑encoded file into `<project>/assets/media`.
///
/// * `name` – suggested filename (the extension is kept; if none is given we use `.bin`).
/// * `data_base64` – the file contents encoded as base‑64.
/// * Returns `{ success, name, size }` on success or `{ success: false, error }` on failure.
pub fn upload_media(project_dir: &std::path::Path, name: &str, data_base64: &str) -> serde_json::Value {
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data_base64.trim())
        .unwrap_or_default();

    // ---- pick an extension from the supplied name, otherwise use "bin" ----
    let ext = Path::new(name)
        .extension()
        .map(|e| e.to_string_lossy().to_string())
        .unwrap_or_else(|| "bin".to_string());

    // ---- a file‑safe name: keep alphanumerics, hyphens and underscores ----
    fn sanitize(s: &str) -> String {
        s.replace(|c: char| !c.is_alphanumeric() && c != '-' && c != '_' && c != '.', "-")
            .trim_matches('-')
            .to_string()
    }
    let safe_name = sanitize(name);
    // Keep the extension the caller supplied (already inside the sanitized
    // name); only append the fallback extension when none is present.
    let file_name = if safe_name.is_empty() {
        format!("media.{}", ext)
    } else if safe_name.contains('.') {
        safe_name
    } else {
        format!("{}.{}", safe_name, ext)
    };
    let target_dir = project_dir.join("assets/media");
    let _ = std::fs::create_dir_all(&target_dir);
    let target = target_dir.join(&file_name);
    if std::fs::write(&target, &bytes).is_ok() {
        json!({ "success": true, "name": file_name, "size": bytes.len() })
    } else {
        json!({ "success": false, "error": "Could not write file" })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn list_media_returns_empty_for_missing_dir() {
        assert_eq!(list_media(Path::new("does-not-exist")), json!([]));
    }

    #[test]
    fn list_and_upload_round_trip() {
        let dir = std::env::temp_dir().join(format!("nova-media-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let result = upload_media(&dir, "hello file.txt", "aGVsbG8=");
        assert_eq!(
            result,
            json!({ "success": true, "name": "hello-file.txt", "size": 5 })
        );
        let listed = list_media(&dir);
        assert_eq!(listed, json!([{ "name": "hello-file.txt", "size": 5, "kind": "media" }]));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn upload_defaults_name_and_extension() {
        let dir = std::env::temp_dir().join(format!("nova-media-test2-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let result = upload_media(&dir, "!!!", "aGVsbG8=");
        assert_eq!(
            result,
            json!({ "success": true, "name": "media.bin", "size": 5 })
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}