//! The Nova desktop shell (GAP-PKG-01).
//!
//! The Studio is served by the DevServer, which is Node. The shell therefore
//! does three things and nothing else:
//!
//! 1. it starts the **sidecar** (`sidecar/nova-sidecar.mjs`) and reads the
//!    port it reports,
//! 2. it opens the **Studio** in a window,
//! 3. it stops the sidecar when the app exits.
//!
//! The window hosts the Studio, and the Studio hosts the preview - the
//! preview stays where it is, in the Studio's frame. Moving it into its own
//! webview would give the preview its own JavaScript realm (and with it a
//! process boundary), but the visual editor reads the preview's DOM, and that
//! only works in the same realm. That is the next milestone, together with
//! the capability token that protects the API from a compromised renderer.

use std::io::{BufRead, BufReader};
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;

use tauri::{Manager, Url, WebviewUrl, WebviewWindowBuilder};

/// The sidecar process, so it can be stopped when the app exits.
struct Sidecar(Mutex<Option<Child>>);

/// The project the shell opens. `NOVA_PROJECT` overrides the current
/// directory.
fn project_dir() -> String {
    std::env::var("NOVA_PROJECT").unwrap_or_else(|_| ".".to_string())
}

/// The sidecar script, next to this file's crate.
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

/// Start the sidecar and wait for the line that reports the port.
fn start_sidecar() -> Result<(Child, String), String> {
    let mut child = Command::new(node_executable())
        .arg(sidecar_script())
        .arg(project_dir())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()
        .map_err(|err| format!("the sidecar could not be started: {err}"))?;

    let stdout = child.stdout.take().ok_or("the sidecar has no stdout")?;
    let mut reader = BufReader::new(stdout);
    let mut line = String::new();
    reader.read_line(&mut line)
        .map_err(|err| format!("the sidecar did not report a port: {err}"))?;

    let ready: serde_json::Value = serde_json::from_str(line.trim())
        .map_err(|err| format!("the sidecar reported something unexpected: {err}"))?;
    let studio = ready
        .get("studio")
        .and_then(|value| value.as_str())
        .ok_or("the sidecar did not report the Studio url")?
        .to_string();

    Ok((child, studio))
}

fn main() {
    tauri::Builder::default()
        .setup(|app| {
            let (child, studio) = start_sidecar().map_err(std::io::Error::other)?;
            let url = Url::parse(&studio).map_err(std::io::Error::other)?;

            WebviewWindowBuilder::new(app, "main", WebviewUrl::External(url))
                .title("Nova")
                .inner_size(1440.0, 900.0)
                .min_inner_size(960.0, 640.0)
                .build()?;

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
