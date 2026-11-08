//! The `@nova/assets` port: the AST-01 asset manager behind the Studio
//! `GET /__nova_api/assets` + `POST /__nova_api/assets/import|remove`. Every
//! file in `assets/` gets a content hash and a conservative reference count
//! (a source counts as a reference when it contains the asset path or its
//! base name), so unused and duplicate reports never miss a real reference.

use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};

pub const DEFAULT_ASSETS_DIR: &str = "assets";

/// The TS `MAX_ASSET_UPLOAD_BYTES` (the import endpoint's 413 threshold).
pub const MAX_ASSET_UPLOAD_BYTES: usize = 64 * 1024 * 1024;

/// The TS `KIND_BY_EXTENSION` buckets.
pub fn kind_for_extension(ext: &str) -> &'static str {
    match ext {
        "png" | "jpg" | "jpeg" | "gif" | "webp" | "avif" | "svg" | "bmp" | "ico" | "tiff"
        | "tif" => "image",
        "mp4" | "webm" | "mov" | "mkv" | "avi" | "m4v" => "video",
        "mp3" | "wav" | "ogg" | "oga" | "flac" | "aac" | "m4a" => "audio",
        "woff" | "woff2" | "ttf" | "otf" | "eot" => "font",
        "glb" | "gltf" | "ktx2" => "model",
        _ => "other",
    }
}

/// The TS `hashBytes` (lowercase hex SHA-256).
pub fn hash_bytes(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    let digest = hasher.finalize();
    hex_of(&digest)
}

fn hex_of(digest: &[u8]) -> String {
    let mut out = String::with_capacity(digest.len() * 2);
    for byte in digest {
        out.push_str(&format!("{:02x}", byte));
    }
    out
}

pub fn hash_file(path: &Path) -> String {
    match std::fs::read(path) {
        Ok(bytes) => hash_bytes(&bytes),
        Err(_) => hash_bytes(&[]),
    }
}

/// Strip directory components and unsafe characters from a file name (the
/// TS `sanitizeFileName`, with the Windows reserved-name guard).
pub fn sanitize_file_name(file_name: &str) -> String {
    let base = file_name
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(file_name);
    let cleaned_chars: String = base
        .chars()
        .map(|c| {
            let needs = ('\u{0}'..='\u{1f}').contains(&c) || "<>:\"|?*".contains(c);
            if needs {
                '_'
            } else {
                c
            }
        })
        .collect();
    // `/^\.+/` + trim().replace(/[. ]+$/g, "").
    let stripped = cleaned_chars.trim_start_matches('.').trim();
    let without_trailing = strip_trailing_dots_spaces(stripped);
    let reserved_stem: String = without_trailing
        .split('.')
        .next()
        .unwrap_or("")
        .to_uppercase();
    let reserved = matches!(
        reserved_stem.as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "COM1" | "COM2" | "COM3" | "COM4" | "COM5" | "COM6"
        | "COM7" | "COM8" | "COM9" | "LPT1" | "LPT2" | "LPT3" | "LPT4" | "LPT5" | "LPT6"
        | "LPT7" | "LPT8" | "LPT9"
    );
    let final_name = if reserved {
        format!("_{}", without_trailing)
    } else {
        without_trailing
    };
    if final_name.is_empty() {
        "asset".to_string()
    } else {
        final_name
    }
}

fn strip_trailing_dots_spaces(value: &str) -> String {
    let mut end = value.len();
    while end > 0 {
        let ch = value[end - 1..].chars().next().expect("nonempty");
        if ch == '.' || ch == ' ' {
            end -= ch.len_utf8();
        } else {
            break;
        }
    }
    value[..end].to_string()
}

fn with_suffix(file_name: &str, suffix: usize) -> String {
    let ext = std::path::Path::new(file_name)
        .extension()
        .map(|e| format!(".{}", e.to_string_lossy()))
        .unwrap_or_default();
    let stem_len = file_name.len().saturating_sub(ext.len());
    format!("{}-{}{}", &file_name[..stem_len], suffix, ext)
}

/// Best-effort atomic write: temp file in the same directory, then rename.
fn atomic_write_bytes(file_path: &Path, bytes: &[u8]) {
    let dir = file_path.parent().expect("has parent");
    let _ = std::fs::create_dir_all(dir);
    let temp = dir.join(format!(
        ".{}.{}.{}.tmp",
        file_path.file_name().map(|n| n.to_string_lossy()).unwrap_or_default(),
        std::process::id(),
        now_ms()
    ));
    if std::fs::write(&temp, bytes).is_ok() {
        let _ = std::fs::rename(&temp, file_path);
    }
    let _ = std::fs::remove_file(&temp);
}

/// Wall-clock milliseconds (the TS `Date.now()` shapes).
pub fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn walk_files(dir: &Path, out: &mut Vec<PathBuf>) {
    let entries = match std::fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(_) => return,
    };
    for entry in entries.flatten() {
        let abs = entry.path();
        if abs.is_dir() {
            walk_files(&abs, out);
        } else if abs.is_file() {
            out.push(abs);
        }
    }
}

fn rel_posix(project_dir: &Path, abs: &Path) -> String {
    // The absolute may be canonical (the guarded joins) or lexical (the
    // walks): strip whichever root spelling prefixes it.
    for root in [
        Some(project_dir.to_path_buf()),
        project_dir.canonicalize().ok(),
    ]
    .into_iter()
    .flatten()
    {
        if let Ok(rel) = abs.strip_prefix(&root) {
            return rel.to_string_lossy().replace('\\', "/");
        }
    }
    abs.to_string_lossy().replace('\\', "/")
}

fn is_inside(project_dir: &Path, abs: &Path) -> bool {
    abs.starts_with(project_dir)
}

/// One indexed asset record (the TS wire shape; `referencedBy`/`used` are set
/// by the source cross-reference pass).
pub struct AssetRecord {
    pub path: String,
    pub ext: String,
    pub kind: &'static str,
    pub size: u64,
    pub hash: String,
    pub referenced_by: Vec<String>,
    pub used: bool,
}

/// The index a rescan produces (the scheduler's stale/refreshing flags stay a
/// documented divergence: the kernel computes fresh per request).
pub struct AssetIndex {
    pub assets_dir: String,
    pub assets: Vec<AssetRecord>,
    pub scanned_sources: usize,
}

/// The TS `scanAssets`: every file under `assets/`, cross-referenced against
/// the `.nv` sources, sorted by project-relative POSIX path.
pub fn scan_assets(project_dir: &Path) -> AssetIndex {
    let root = project_dir;
    let assets_abs = root.join(DEFAULT_ASSETS_DIR);

    let mut assets: Vec<AssetRecord> = Vec::new();
    if assets_abs.exists() {
        let mut files: Vec<PathBuf> = Vec::new();
        walk_files(&assets_abs, &mut files);
        for abs in files {
            let ext_full = abs
                .extension()
                .map(|e| e.to_string_lossy().to_ascii_lowercase())
                .unwrap_or_default();
            assets.push(AssetRecord {
                path: rel_posix(root, &abs),
                ext: ext_full.clone(),
                kind: kind_for_extension(&ext_full),
                size: std::fs::metadata(&abs).map(|m| m.len()).unwrap_or(0),
                hash: hash_file(&abs),
                referenced_by: Vec::new(),
                used: false,
            });
        }
    }

    // The sources: every `.nv` outside the assets directory.
    let mut all_files: Vec<PathBuf> = Vec::new();
    walk_files(root, &mut all_files);
    let sources: Vec<(String, String)> = all_files
        .into_iter()
        .filter(|abs| !is_inside(&assets_abs, abs))
        .filter(|abs| {
            abs.extension()
                .map(|e| e.to_string_lossy().eq_ignore_ascii_case("nv"))
                .unwrap_or(false)
        })
        .map(|abs| {
            (
                rel_posix(root, &abs),
                std::fs::read_to_string(&abs).unwrap_or_default(),
            )
        })
        .collect();

    for asset in assets.iter_mut() {
        let base = asset.path.rsplit('/').next().unwrap_or("").to_string();
        for (rel, text) in sources.iter() {
            if text.contains(&asset.path) || text.contains(&base) {
                asset.referenced_by.push(rel.clone());
            }
        }
        asset.used = !asset.referenced_by.is_empty();
    }

    assets.sort_by(|a, b| a.path.cmp(&b.path));

    AssetIndex {
        assets_dir: DEFAULT_ASSETS_DIR.to_string(),
        assets,
        scanned_sources: sources.len(),
    }
}

/// The TS `findDuplicates` groups (hash-keyed buckets with more than one
/// member), as the wire `[[path, ...],[...]]` arrays.
pub fn duplicate_groups_json(index: &AssetIndex) -> Value {
    let mut by_hash: Vec<(&str, Vec<&str>)> = Vec::new();
    for asset in index.assets.iter() {
        if let Some(entry) = by_hash.iter_mut().find(|(h, _)| *h == asset.hash.as_str()) {
            entry.1.push(&asset.path);
        } else {
            by_hash.push((asset.hash.as_str(), vec![&asset.path]));
        }
    }
    let groups: Vec<Value> = by_hash
        .into_iter()
        .filter(|(_, group)| group.len() > 1)
        .map(|(_, group)| json!(group))
        .collect();
    json!(groups)
}

/// The wire shape of the asset list (the TS per-record key set).
pub fn assets_json(index: &AssetIndex) -> Value {
    json!(index
        .assets
        .iter()
        .map(|asset| json!({
            "path": asset.path.clone(),
            "kind": asset.kind,
            "size": asset.size,
            "hash": asset.hash.clone(),
            "used": asset.used,
            "referencedBy": asset.referenced_by.clone(),
        }))
        .collect::<Vec<_>>())
}

/// The result of the import endpoint (the TS `ImportAssetResult` wire keys).
pub struct ImportResult {
    pub created: bool,
    pub path: String,
    pub hash: String,
}

/// The TS `importAsset` (de-duplicating by name + content).
pub fn import_asset(project_dir: &Path, file_name: &str, bytes: &[u8], subdir: Option<&str>) -> ImportResult {
    let root = project_dir;
    let assets_root = root.join(DEFAULT_ASSETS_DIR);
    let dir_abs = match subdir {
        Some(sub) => assets_root.join(sub),
        None => assets_root,
    };
    let _ = std::fs::create_dir_all(&dir_abs);

    let safe_name = sanitize_file_name(file_name);
    let hash = hash_bytes(bytes);

    let mut candidate = safe_name.clone();
    let mut counter = 0;
    loop {
        let abs = dir_abs.join(&candidate);
        if !abs.exists() {
            atomic_write_bytes(&abs, bytes);
            return ImportResult {
                created: true,
                path: rel_posix(root, &abs),
                hash,
            };
        }
        if hash_file(&abs) == hash {
            return ImportResult {
                created: false,
                path: rel_posix(root, &abs),
                hash,
            };
        }
        counter += 1;
        candidate = with_suffix(&safe_name, counter);
    }
}

/// The TS `removeAsset` result.
pub struct RemoveResult {
    pub removed: bool,
    pub referenced_by: Vec<String>,
}

/// The TS `removeAsset`: assets-root-contained files only, referenced files
/// refused with their referencing sources unless `force`.
pub fn remove_asset(project_dir: &Path, asset_path: &str, force: bool) -> RemoveResult {
    let root = project_dir;
    let assets_root = root.join(DEFAULT_ASSETS_DIR);
    let Some(abs) = safe_join(root, asset_path) else {
        return RemoveResult {
            removed: false,
            referenced_by: Vec::new(),
        };
    };
    // The canonical form is the only comparison that survives the \\?\
    // guarded joins (abs is canonical; a lexical assets root is not).
    let canonical_assets_root = assets_root.canonicalize().ok();
    let contained = canonical_assets_root
        .as_ref()
        .map(|canon| abs.starts_with(canon) && abs != *canon)
        .unwrap_or(false);
    let absent = RemoveResult {
        removed: false,
        referenced_by: Vec::new(),
    };
    if !abs.exists() {
        return absent;
    }
    if !abs.is_file() {
        return absent;
    }
    if !contained {
        return absent;
    }
    if !force {
        let index = scan_assets(root);
        let target = rel_posix(root, &abs);
        if let Some(record) = index.assets.iter().find(|asset| asset.path == target) {
            if !record.referenced_by.is_empty() {
                return RemoveResult {
                    removed: false,
                    referenced_by: record.referenced_by.clone(),
                };
            }
        }
    }
    let _ = std::fs::remove_file(&abs);
    RemoveResult {
        removed: true,
        referenced_by: Vec::new(),
    }
}

/// `assertInsideRoot`: resolve a project-relative path that must stay inside
/// the project (None = escapes or does not resolve).
fn safe_join(root: &Path, rel: &str) -> Option<PathBuf> {
    let canonical_root = root.canonicalize().ok()?;
    let joined = canonical_root.join(rel);
    let canonical = joined.canonicalize().ok()?;
    if canonical.starts_with(&canonical_root) {
        Some(canonical)
    } else {
        None
    }
}
