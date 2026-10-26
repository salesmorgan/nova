# The Nova desktop shell (GAP-PKG-01)

The Studio is served by the DevServer, which is Node. The shell is a thin
Rust (Tauri) window around it:

```
┌──────────────────────────┐
│  nova-desktop (Rust)     │
│  ├── sidecar: node       │  ← the DevServer (the filesystem lives here)
│  ├── webview: the Studio │  ← http://127.0.0.1:<port>/__nova_studio
│  └── webview: the preview│  ← its own realm (origin-gated API)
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
| `src/main.rs` | the shell: resolves the runtime, starts the sidecar, opens the Studio and the preview, stops the sidecar on exit |
| `sidecar/sidecar-core.mjs` | the sidecar logic: verifies the engine identity, starts the DevServer, reports the port, runs the background update check |
| `sidecar/nova-sidecar.mjs` | the development entry point (loads the built workspace packages) |
| `scripts/package-runtime.mjs` | assembles `runtime/`: the bundled Node, one sidecar bundle, the esbuild/sharp payloads, the media worker |
| `scripts/build-installer.mjs` | builds the MSI/NSIS installers, verifies the signature, emits a signed `latest.json` |
| `scripts/sign-windows.mjs` | the `signtool` wrapper; the PFX password stays in the environment |
| `scripts/sign-update-manifest.mjs` | re-signs a `latest.json` with the release key |
| `scripts/lib/signing.mjs` | the signing/update-manifest rules (used by the scripts and the tests) |
| `tauri.conf.json` | the Tauri configuration (windows, CSP, bundle resources) |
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
| `NOVA_NODE` | the node executable for development (default: `node` from the PATH) |
| `NOVA_SIDECAR` | the sidecar script for development (default: `sidecar/nova-sidecar.mjs`) |
| `NOVA_PREVIEW_WINDOW` | `0` disables the separate preview window |
| `NOVA_AUTO_UPDATE` | `1` downloads and runs the installer when an update is found |
| `NOVA_UPDATE_MANIFEST` | the manifest URL; the check is disabled when unset |
| `NOVA_UPDATE_PUBLIC_KEY` | the Ed25519 public key that signs the manifest |
| `NOVA_UPDATE_ALLOW_UNSIGNED` | `1` skips signature verification (development only) |

## Building the installer

```bash
pnpm runtime:build                  # assemble runtime/ (bundled Node + sidecar)
pnpm installer:build:unsigned       # a local, unsigned build
pnpm installer:build                # a distribution build (requires a certificate)
```

The installer is **self-contained**: `runtime/node/node.exe` is the Node the
sidecar runs on, `runtime/app/nova-sidecar.cjs` is one esbuild bundle of the
sidecar, and `runtime/app/node_modules` holds the native payloads the bundle
needs (esbuild, optionally sharp). The shell strips `NODE_OPTIONS`/`NODE_PATH`
from the engine's environment (nothing external may bootstrap into it), and
the sidecar verifies at boot - via the hashes in `runtime.json` - that it is
running the exact engine and sidecar bundle the packager wrote; a mismatch
fails closed with a "reinstall Nova" error. `package-runtime.mjs` additionally
refuses to vendor an engine older than `NOVA_NODE_MIN_MAJOR` (default: 20). `tauri.conf.json` ships `runtime/**/*` as a
bundle resource, and `main.rs` prefers it over the development `node`.

Signing (fail-closed unless `--unsigned`):

| variable | meaning |
|---|---|
| `NOVA_SIGN_CERT_THUMBPRINT` | signs from the certificate store (`/sha1`, self-hosted runners) |
| `NOVA_SIGN_PFX` + `NOVA_SIGN_PFX_PASSWORD` | a PFX **file path**, or the PFX's base64 content (`sign-windows.mjs` writes the secret to a temp file for signtool and removes it afterwards) |
| `NOVA_SIGNTOOL` | `signtool` (default: from the PATH) |
| `NOVA_SIGN_TIMESTAMP_URL` | the timestamp server |
| `NOVA_SIGN_DIGEST` | `sha256` (default) |

The build verifies each installer with `signtool verify /pa`. With
`NOVA_UPDATE_SIGNING_KEY` and `NOVA_UPDATE_BASE_URL` set it also writes a
signed `target/release/bundle/latest.json`:

```json
{
  "version": "0.2.0",
  "notes": "...",
  "pub_date": "2026-10-25T00:00:00.000Z",
  "platforms": {
    "windows-x86_64": { "url": "https://.../Nova_0.2.0_x64.msi", "sha256": "...", "size": 1 }
  },
  "signature": "base64(ed25519(canonical payload))"
}
```

`nova update --manifest <url> --public-key <pem>` verifies that signature,
compares versions, downloads the artifact, checks its SHA-256, and (with
`--apply`) runs it. The sidecar runs the same check in the background and
prints one `{"type":"update", ...}` line; `NOVA_AUTO_UPDATE=1` applies it.

The CI workflow (`.github/workflows/desktop.yml`) builds an unsigned installer
on every PR and a signed one on a tag/manual run. The repository secrets the
signed run consumes are `NOVA_SIGN_CERT_THUMBPRINT` **or**
`NOVA_SIGN_PFX` + `NOVA_SIGN_PFX_PASSWORD` (base64 content or a file path),
`NOVA_UPDATE_SIGNING_KEY` and `NOVA_UPDATE_BASE_URL`.

For the public `latest.json` hosting the workflow can publish the release
artifacts and the signed manifest to a `gh-pages` branch for you: set the
repository **variable** `NOVA_UPDATE_GHPAGES=1` and point
`NOVA_UPDATE_BASE_URL` at the Pages URL of the `update/` subtree
(`https://<owner>.github.io/<repo>/update/`). Only that subtree is written;
the rest of the branch is left alone, and a run that changes nothing does not
create a commit (`scripts/publish-update-pages.mjs`). Owning the real
certificate remains the only external input.

### Trying signing and the update host locally

A real distribution certificate and a public host are external inputs, but the
whole pipeline can be exercised locally:

```powershell
# 1. A self-signed code-signing certificate (CurrentUser\My) + PFX export.
pnpm cert:dev
$env:NOVA_SIGN_CERT_THUMBPRINT = "<thumbprint printed by the script>"

# 2. The Ed25519 key that signs latest.json (written to .secrets/, git-ignored).
pnpm update:key

# 3. Build, then serve the artifacts + a signed latest.json on one origin.
pnpm installer:build
pnpm update:host --dir target/release/bundle --port 8099 `
  --key .secrets/update-key.pem --base-url http://127.0.0.1:8099

# 4. Verify from the CLI (check + download; add --apply to run the installer).
node ../../packages/cli/dist/bin.js update \
  --manifest http://127.0.0.1:8099/latest.json \
  --public-key .secrets/update-key.pub.pem --current-version 0.1.0
```

`dev-certificate.ps1` keeps the private key in the certificate store (or the
PFX under `.secrets/`, never in the generated Tauri config). A self-signed
certificate still triggers SmartScreen on other machines - it proves the
pipeline, not public trust. `serve-update-manifest.mjs` reads the version from
`package.json` (or `--version`), signs with `packages/cli/dist/update.js`, and
serves only the installers it finds under `msi/`/`nsis/`; put it behind TLS for
anything beyond localhost.

## The Rust toolchain

The build needs the **Rust MSVC toolchain** and the **WebView2 SDK** (the
`webview2-com-sys` crate builds the COM bindings from it). With the default
*GNU* toolchain the build fails inside a path that contains a space - the
resource compiler passes the path to the C compiler unquoted:

```
cc1.exe: fatal error: own\: No such file or directory
```

So either build from a path without spaces, or install the MSVC toolchain
(`rustup toolchain install stable-x86_64-pc-windows-msvc`) and the Visual
Studio Build Tools.

## The preview window

The shell opens the preview as a separate `WebviewWindow` (its own JavaScript
realm), pointed at a **separate preview origin**: the sidecar runs a second
loopback proxy (`http://127.0.0.1:<proxyPort>/`) in front of the DevServer. The
proxy forwards pages, assets, HMR and the canvas relay only - `/__nova_api/*`
is blocked except the page-side recorder endpoints (`/__nova_api/replay` and
`/__nova_api/analytics` POSTs) - and `/__nova_studio`/`/studio` never resolve,
so a compromise or stray script inside the preview cannot reach the Studio's
API surface, DOM bridge or capability token.

Because the two windows no longer share an origin, the DOM bridge cannot use
`postMessage` frame plumbing. Instead, both sides talk through a small
server relay on the DevServer origin: the bridge sends selection, drag,
highlight, scroll, overflow and navigate messages with `POST
/__nova_preview/send` and receives Studio commands on an
`EventSource('/__nova_preview/events?role=preview|studio')` stream. The relay
is deliberately routed outside `/__nova_api/` so the preview needs no Studio
capability token. The Studio runs at `.../?desktop=1` (that flag switches it
off the embedded iframe and onto the relay); the low-quality image
placeholders work in the preview too: the sidecar passes the pure
read-and-compute image utilities (`media/lqip`, `media/image-info`) through
(GAP-MED-01), while every other `/__nova_api` route stays invisible from the
preview origin.

The preview window gets its own `data_directory` and an `on_navigation`
allow-list (the preview origin + `about:blank`), so it cannot navigate
elsewhere. The proxy also strips the `Origin` header on forwarded requests, so
the DevServer's trust checks for the Studio keep working behind it.
