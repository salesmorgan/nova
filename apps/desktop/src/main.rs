//! The Nova desktop shell (GAP-PKG-01).
//!
//! The Studio is served by the DevServer, which is Node. The shell therefore
//! does four things and nothing else:
//!
//! 1. it starts the **sidecar** (packaged: the bundled Node + runtime bundle;
//!    development: `sidecar/nova-sidecar.mjs`) and reads the port it reports,
//! 2. it opens the **Studio** in a window,
//! 3. it opens the **preview in its own webview** - a separate JavaScript
//!    realm from the Studio, so a page in the preview cannot reach the
//!    Studio's globals (the API is already origin-gated, F-31),
//! 4. it stops the sidecar when the app exits.
//!
//! The update check (F-76) runs in the sidecar: it reads the signed manifest,
//! verifies the Ed25519 signature and reports an `update` line, which the
//! shell logs. With `NOVA_AUTO_UPDATE=1` the sidecar downloads and launches
//! the installer.

// Release builds are a GUI app: clicking the icon must open the Studio
// straight away, with NO terminal/console window behind it. Debug builds
// keep the console so `cargo tauri dev` logs stay visible.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::io::{BufRead, BufReader};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;

// Windows-only: the CREATE_NO_WINDOW flag for child spawns.
#[cfg(windows)]
use std::os::windows::process::CommandExt;

use tauri::{AppHandle, Manager, Url, WebviewUrl, WebviewWindowBuilder};

/// Windows: spawn children without a console window (CREATE_NO_WINDOW).
/// The sidecar is a Node process — without this flag it pops a second
/// terminal next to the Studio window on every launch.
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// The sidecar process, so it can be stopped when the app exits.
struct Sidecar(Mutex<Option<Child>>);

/// The project the shell opens. `NOVA_PROJECT` overrides the current
/// directory.
fn project_dir() -> String {
    std::env::var("NOVA_PROJECT").unwrap_or_else(|_| ".".to_string())
}

/// The packaged runtime (the bundled Node + the bundled sidecar), when the
/// installer shipped one. `None` in the repository.
fn packaged_runtime(app: &AppHandle) -> Option<(PathBuf, PathBuf)> {
    let root = app.path().resource_dir().ok()?.join("runtime");
    let node = root
        .join("node")
        .join(if cfg!(windows) { "node.exe" } else { "node" });
    let sidecar = root.join("app").join("nova-sidecar.cjs");
    if node.is_file() && sidecar.is_file() {
        Some((node, sidecar))
    } else {
        None
    }
}

/// The development sidecar script, next to this file's crate.
fn sidecar_script() -> String {
    let exe_dir = std::env::current_exe().ok().and_then(|p| {
        p.parent()
            .and_then(|p| p.parent())
            .and_then(|p| p.parent())
            .map(|root| root.join("sidecar").join("nova-sidecar.mjs"))
    });
    exe_dir
        .or_else(|| {
            std::env::current_dir()
                .ok()
                .map(|dir| dir.join("sidecar").join("nova-sidecar.mjs"))
        })
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_else(|| "sidecar/nova-sidecar.mjs".to_string())
}

/// The node executable: `NOVA_NODE` overrides it.
fn node_executable() -> String {
    std::env::var("NOVA_NODE").unwrap_or_else(|_| "node".to_string())
}

/// Start the sidecar and wait for the line that reports the ports.
fn start_sidecar(app: &AppHandle) -> Result<(Child, String, String, bool), String> {
    // Fail closed on a damaged install: if this is an installed app (the
    // runtime manifest is present) but the vendored engine or sidecar is
    // gone, the sidecar must NOT silently fall back to whatever `node` is on
    // the system's PATH (GAP-PKG-01, the "Nova's engine only" boundary).
    if let Ok(resource) = app.path().resource_dir() {
        let root = resource.join("runtime");
        if root.join("runtime.json").is_file() && packaged_runtime(app).is_none() {
            return Err(
                "the vendored runtime is damaged: runtime.json is present but the \
                 engine or sidecar bundle is missing. Reinstall Nova."
                    .to_string(),
            );
        }
    }
    let (node, script) = match packaged_runtime(app) {
        Some((node, script)) => (node.to_string_lossy().to_string(), script.to_string_lossy().to_string()),
        None => (
            std::env::var("NOVA_NODE").unwrap_or_else(|_| node_executable()),
            std::env::var("NOVA_SIDECAR").unwrap_or_else(|_| sidecar_script()),
        ),
    };
    // Windows: `resource_dir()` can come back as an extended-length path
    // (\\?\C:\...). CreateProcess handles it, but Node cannot resolve a
    // \\?\-prefixed entry script (EISDIR on the bare drive), so normalise.
    let strip_extended = |p: &String| -> String {
        match p.strip_prefix(r"\\?\UNC\") {
            Some(rest) => format!(r"\\{rest}"),
            None => p.strip_prefix(r"\\?\").map(str::to_string).unwrap_or_else(|| p.clone()),
        }
    };
    let node = strip_extended(&node);
    let script = strip_extended(&script);
    // The sidecar remembers the last opened folder in the app-local data
    // dir: on a manifest-less boot it reopens that folder (VS Code's
    // restore-workspace behaviour); Close Folder clears the file.
    let recent_project = app
        .path()
        .app_local_data_dir()
        .ok()
        .map(|dir| {
            let _ = std::fs::create_dir_all(&dir);
            dir.join("last-project.json").to_string_lossy().to_string()
        });
    let mut child_cmd = Command::new(node);
    child_cmd
        .arg(script)
        .arg(project_dir())
        .env("NOVA_VERSION", env!("CARGO_PKG_VERSION"))
        // Nova's engine runs alone: the environment must not redirect it. A
        // system NODE_OPTIONS/NODE_PATH would execute arbitrary bootstrap code
        // inside the vendored runtime, so the packaged layout strips both.
        .env_remove("NODE_OPTIONS")
        .env_remove("NODE_PATH");
    // Windows: never give the sidecar a visible console window.
    #[cfg(windows)]
    child_cmd.creation_flags(CREATE_NO_WINDOW);
    if let Some(recent) = &recent_project {
        child_cmd.env("NOVA_RECENT_PROJECT", recent);
    }
    let mut child = child_cmd
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()
        .map_err(|err| format!("the sidecar could not be started: {err}"))?;

    let stdout = child.stdout.take().ok_or("the sidecar has no stdout")?;
    let mut reader = BufReader::new(stdout);
    let mut line = String::new();
    reader
        .read_line(&mut line)
        .map_err(|err| format!("the sidecar did not report a port: {err}"))?;

    let ready: serde_json::Value = serde_json::from_str(line.trim())
        .map_err(|err| format!("the sidecar reported something unexpected: {err}"))?;
    let studio = ready
        .get("studio")
        .and_then(|value| value.as_str())
        .ok_or("the sidecar did not report the Studio url")?
        .to_string();
    let preview = ready
        .get("preview")
        .and_then(|value| value.as_str())
        .unwrap_or(&studio)
        .to_string();

    // The sidecar keeps reporting: an available update (F-76) is logged; the
    // installer itself is launched by the sidecar when auto-update is on.
    std::thread::spawn(move || {
        let mut line = String::new();
        while reader.read_line(&mut line).unwrap_or(0) > 0 {
            if let Ok(value) = serde_json::from_str::<serde_json::Value>(line.trim()) {
                if value.get("type").and_then(|t| t.as_str()) == Some("update") {
                    if value.get("available").and_then(|a| a.as_bool()) == Some(true) {
                        eprintln!(
                            "[update] Nova {} is available",
                            value.get("version").and_then(|v| v.as_str()).unwrap_or("?")
                        );
                    } else if let Some(err) = value.get("error").and_then(|e| e.as_str()) {
                        eprintln!("[update] check failed: {err}");
                    }
                }
            }
            line.clear();
        }
    });

    // The sidecar reports hasPreview: a bound .nv entry on disk or the
    // project's own static index.html. Without a previewable target the
    // separate preview window stays closed (its empty state would read
    // like a dead end); the Studio's embedded Browser view covers it.
    let has_preview = ready
        .get("hasPreview")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);

    Ok((child, studio, preview, has_preview))
}

fn main() {
    tauri::Builder::default()
        // The dialog plugin: the served Studio page (a remote URL) asks for
        // the native Open Folder / Open File explorer through the IPC gate
        // (capabilities/default.json allows it only for this server origin).
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            let (child, studio, preview, has_preview) = start_sidecar(app.handle())
                .map_err(std::io::Error::other)?;
            let mut url = Url::parse(&studio).map_err(std::io::Error::other)?;
            // GAP-SEC-04 Phase B: the Studio talks to the separate preview
            // through the server relay, not through a parent window handle.
            url.query_pairs_mut().append_pair("desktop", "1");

            WebviewWindowBuilder::new(app, "main", WebviewUrl::External(url))
                .title("Nova")
                .inner_size(1440.0, 900.0)
                .min_inner_size(960.0, 640.0)
                .build()?;

            // F-76: the preview gets its own webview (its own JavaScript
            // realm). The Studio keeps the embedded preview for DOM editing;
            // this window is the isolated view and the capability-token host.
            // A Welcome-screen boot (no folder open yet) keeps it CLOSED:
            // an empty preview page reads like a stray terminal window.
            if has_preview
                && std::env::var("NOVA_PREVIEW_WINDOW").unwrap_or_else(|_| "1".to_string()) != "0"
            {
                let preview_url = Url::parse(&preview).map_err(std::io::Error::other)?;
                // Its own profile keeps the preview in a separate browsing
                // context; navigation is restricted to the preview origin so
                // the window can never walk into the Studio (which is on the
                // server's other origin).
                let preview_origin = preview_url.origin().ascii_serialization();
                let preview_dir = app
                    .path()
                    .app_local_data_dir()
                    .map_err(std::io::Error::other)?
                    .join("preview-webview");
                std::fs::create_dir_all(&preview_dir)?;
                WebviewWindowBuilder::new(app, "preview", WebviewUrl::External(preview_url))
                    .title("Nova Preview")
                    .inner_size(1100.0, 800.0)
                    .data_directory(preview_dir)
                    .on_navigation(move |target| {
                        target.origin().ascii_serialization() == preview_origin
                            || target.as_str() == "about:blank"
                    })
                    .build()?;
            }

            app.manage(Sidecar(Mutex::new(Some(child))));
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("the Nova shell could not be built")
        .run(|app, event| {
            if let tauri::RunEvent::Exit = event {
                if let Some(sidecar) = app.try_state::<Sidecar>() {
                    if let Ok(mut guard) = sidecar.0.lock() {
                        if let Some(mut child) = guard.take() {
                            let _ = child.kill();
                        }
                    }
                }
            }
        });
}
