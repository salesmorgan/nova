# The Nova desktop shell (GAP-PKG-01)

The Studio is served by the DevServer, which is Node. The shell is a thin
Rust (Tauri) window around it:

```
┌──────────────────────────┐
│  nova-desktop (Rust)     │
│  ├── sidecar: node       │  ← the DevServer (the filesystem lives here)
│  └── webview: the Studio │  ← http://127.0.0.1:<port>/__nova_studio
└──────────────────────────┘
```

## Why it exists

- **One installer, one window.** No terminal, no browser, no `pnpm dev`.
- **A process boundary.** The filesystem is only reachable through the Node
  sidecar. A page in the webview cannot touch it directly.
- **The host for the plugin permissions** (`GAP-EXT-01`): a capability model
  only means something where there is a filesystem to scope.

## Layout

| path | what it is |
|---|---|
| `src/main.rs` | the shell: starts the sidecar, opens the Studio, stops the sidecar on exit |
| `sidecar/nova-sidecar.mjs` | the sidecar: starts the DevServer and reports the port |
| `tauri.conf.json` | the Tauri configuration (the window, the CSP, the bundle) |
| `icons/icon.ico` | the application icon |

## Running it

```bash
pnpm install                       # the workspace (the sidecar needs it)
pnpm -r run build                  # the sidecar loads the built packages
cd apps/desktop
pnpm install                       # the Tauri CLI
pnpm shell:dev                     # the shell in development
```

The sidecar can also be run on its own - it prints the port it serves on:

```bash
node sidecar/nova-sidecar.mjs <project-dir>
{"type":"ready","port":54781,"studio":"http://127.0.0.1:54781/__nova_studio","preview":"http://127.0.0.1:54781/"}
```

Environment variables:

| variable | meaning |
|---|---|
| `NOVA_PROJECT` | the project to open (default: the current directory) |
| `NOVA_NODE` | the node executable (default: `node` from the PATH) |

## Building the installer

```bash
pnpm shell:build
```

This needs the **Rust MSVC toolchain** and the **WebView2 SDK** (the
`webview2-com-sys` crate builds the COM bindings from it). With the default
*GNU* toolchain the build fails inside a path that contains a space - the
resource compiler passes the path to the C compiler unquoted:

```
cc1.exe: fatal error: own\: No such file or directory
```

So either build from a path without spaces, or install the MSVC toolchain
(`rustup toolchain install stable-x86_64-pc-windows-msvc`) and the Visual
Studio Build Tools.

**Code signing is not set up.** An unsigned `.msi` installs fine locally, but
it cannot be distributed - that needs a certificate you own.

## What is not done yet

- **The installer is not self-contained.** The sidecar is `node` plus the
  workspace's `node_modules`, so the "installer" is the repository. Bundling
  Node (as a sidecar binary) is the remaining work, and it dominates the
  installer's size.
- **The preview still runs in the Studio's frame.** Moving it into its own
  webview would give it its own JavaScript realm - and with it a capability
  token that a compromised renderer cannot read - but the visual editor reads
  the preview's DOM, and that only works in the same realm. That needs the
  DOM bridge (the preview reporting its state to the Studio) first.
- **Auto-update** is not configured: it needs a server to host the manifests.
