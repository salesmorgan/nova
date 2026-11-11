# Installer Signing & Update Channel Runbook (F-76)

This is the operating manual for Nova's signed update channel. All code exists
and fails closed; this document is the human-side procedure for producing a
signed release and hosting it.

## 1. How it works (map to code)

| Piece | Code | Behaviour |
| --- | --- | --- |
| Manifest schema + canonical payload | `packages/cli/src/update.ts` (`UpdateManifest`, `canonicalUpdatePayload`) | Fixed field order, sorted platform keys — signature survives JSON re-formatting |
| Signing | `signUpdateManifest` (`update.ts:127`) | Ed25519 over the canonical payload, base64 |
| Verification | `verifyUpdateManifest` (`update.ts:105`) | Refuses a manifest with **no** signature; refuses a bad signature |
| Installer hash | `update.ts:213` | The downloaded installer's SHA-256 must equal the manifest entry |
| CLI | `nova update` (`packages/cli/src/bin.ts:1201`) | `--manifest`, `--public-key`, `--current-version`, `--platform <os-arch>`, `--apply`, `--json`, `--allow-unsigned` |
| Env vars | `bin.ts:1206-1209` | `NOVA_UPDATE_MANIFEST`, `NOVA_UPDATE_PUBLIC_KEY`, `NOVA_UPDATE_ALLOW_UNSIGNED=1` |
| Apply | `applyUpdate` (`update.ts:235`) | Runs `msiexec /i` (Windows) etc. |

The channel **fails closed**: no signature, wrong signature, wrong hash, or an
unparseable manifest aborts the update. `--allow-unsigned` /
`NOVA_UPDATE_ALLOW_UNSIGNED=1` exists only for local development and prints a
loud warning; never set it in CI or on user machines.

## 2. Generate the release key pair (once)

```powershell
node -e "const c=require('node:crypto');const {publicKey,privateKey}=c.generateKeyPairSync('ed25519');console.log('PRIVATE (PKCS#8, keep secret):');console.log(privateKey.export({type:'pkcs8',format:'pem'}).toString());console.log('PUBLIC:');console.log(publicKey.export({type:'spki',format:'pem'}).toString())"
```

- Store the **private** key in a secret manager (never in the repo, never on
  the build agent longer than the release job).
- Publish the **public** key in the CLI docs/release notes; clients pass it via
  `NOVA_UPDATE_PUBLIC_KEY` or `--public-key` (PEM or base64 PKCS#8, see
  `readKey` in `update.ts`).
- One key per channel (stable/beta) so a beta build can never silently upgrade
  a stable install.

## 3. Produce the manifest

Platforms keys use `updatePlatformKey`: `windows-x86_64`, `darwin-arm64`,
`linux-aarch64`, etc.

```jsonc
// latest.json (unsigned, intermediate form)
{
  "version": "1.4.0",
  "pub_date": "2026-11-11T09:00:00Z",
  "notes": "…",
  "platforms": {
    "windows-x86_64": {
      "url": "https://releases.example.com/nova-1.4.0-x64.msi",
      "sha256": "<lowercase hex digest of the .msi>",
      "size": 71234567
    }
  }
}
```

Compute the digest (PowerShell):

```powershell
(Get-FileHash .\nova-1.4.0-x64.msi -Algorithm SHA256).Hash.ToLower()
```

## 4. Sign it

```powershell
node -e "
const {signUpdateManifest} = require('./packages/cli/dist/update.js');
const fs = require('node:fs');
const unsigned = JSON.parse(fs.readFileSync('latest.json','utf8'));
delete unsigned.signature;
const signed = signUpdateManifest(unsigned, fs.readFileSync('release-key.pkcs8.pem','utf8'));
fs.writeFileSync('latest.json', JSON.stringify(signed, null, 2));
console.log('signature:', signed.signature.slice(0,24)+'…');
"
```

`verifyUpdateManifest` is the acceptance test — run it before publishing:

```powershell
node -e "
const {verifyUpdateManifest} = require('./packages/cli/dist/update.js');
const fs = require('node:fs');
verifyUpdateManifest(JSON.parse(fs.readFileSync('latest.json','utf8')), fs.readFileSync('release-key.pub.pem','utf8'));
console.log('OK');
"
```

## 5. Host it

- Serve `latest.json` over **HTTPS** at a stable URL (this is
  `NOVA_UPDATE_MANIFEST` / `--manifest`).
- Serve the installers next to it; their `sha256` in the manifest is what the
  client enforces, but use HTTPS anyway.
- Keep old installers in place: `version` in the manifest is the pointer, but
  pinned clients may still download older files.

## 6. Release procedure (checklist)

1. Build installers for each platform.
2. SHA-256 each installer; fill `platforms` in `latest.json`.
3. Sign `latest.json` (§4) with the channel's private key.
4. Verify with the public key (§4 acceptance test).
5. Upload installers + `latest.json` to the HTTPS host.
6. From a clean machine: `nova update --manifest <url> --public-key <pem> --json`
   — expect `"available": true` and no signature errors.
7. `nova update --manifest <url> --public-key <pem> --apply` — installer
   launches.
8. Tamper test: flip one byte in `latest.json` → the CLI must **refuse**.

## 7. Authenticode (the installer binaries themselves)

### 7.0 Toolchain requirements (Windows)

- Build the desktop shell with the **MSVC** toolchain
  (`rustup default stable-x86_64-pc-windows-msvc`). The GNU toolchain's
  `windres` fails on repository paths containing spaces (e.g.
  `Downloads\my own techstack`); MSVC uses `rc.exe` and is unaffected.
- Verified locally (2026-11-11): `node scripts/build-installer.mjs --unsigned`
  from `apps/desktop` produces both bundles —
  `Nova_0.1.0_x64_en-US.msi` (43.75 MiB) and
  `Nova_0.1.0_x64-setup.exe` (30.37 MiB) — with the self-contained runtime
  (bundled Node 24 + sidecar, SHA-256 pinned in `runtime/runtime.json`).

### 7.1 Signing

The update channel protects *delivery*; the installer binaries are separately
signed with Authenticode so SmartScreen and the OS trust the file:

```powershell
signtool sign /fd SHA256 /td SHA256 /tr <RFC3161-timestamp-url> /f cert.pfx /p "<password>" nova-1.4.0-x64.msi
```

- `signtool` comes with the Windows SDK; the code-signing certificate
  (`.pfx`, from a CA — OV or EV) is owned by the release manager.
- Always timestamp (`/tr` + `/td`) so signatures stay valid after the cert
  expires.
- Sign **before** hashing into the manifest (the hash must cover the signed
  file).

## 8. Key rotation / revocation

- Rotate by adding the **new** public key to the release notes one release
  before switching the manifest to it; old clients only need the key that
  matches the manifest they were pointed at.
- A compromised key: rotate immediately, publish the new public key, and
  re-sign. Clients never trust unsigned manifests, so revoking a key is simply
  "stop publishing manifests signed with it".

## 9. Development mode

```
NOVA_UPDATE_ALLOW_UNSIGNED=1 nova update --manifest http://127.0.0.1:8000/latest.json
```

Local testing only — unsigned manifests are refused everywhere else by design.
