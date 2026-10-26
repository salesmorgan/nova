/**
 * GAP-PKG-01 Phase 2 helpers: signing configuration and the update manifest.
 *
 * Kept free of side effects so the installer pipeline and its tests share the
 * same rules. The certificate/private key are read from the environment and
 * never printed.
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const SIGN_WINDOWS_SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "sign-windows.mjs");

/**
 * The Windows Authenticode configuration for `tauri build`.
 *
 * - `NOVA_SIGN_CERT_THUMBPRINT`: a certificate in the user's store.
 * - `NOVA_SIGN_PFX` (+ `NOVA_SIGN_PFX_PASSWORD`): a PFX file, signed through
 *   `signtool` as a custom command.
 *
 * Neither set means an unsigned build: allowed for local development only.
 */
export function signingConfigFromEnv(env = process.env) {
  const thumbprint = (env.NOVA_SIGN_CERT_THUMBPRINT ?? "").trim();
  const pfx = (env.NOVA_SIGN_PFX ?? "").trim();
  const timestampUrl = env.NOVA_SIGN_TIMESTAMP_URL ?? "http://timestamp.digicert.com";
  const digest = env.NOVA_SIGN_DIGEST ?? "sha256";
  const signtool = env.NOVA_SIGNTOOL ?? "signtool";

  if (thumbprint.length > 0 && pfx.length > 0) {
    throw new Error("set either NOVA_SIGN_CERT_THUMBPRINT or NOVA_SIGN_PFX, not both");
  }
  if (thumbprint.length > 0) {
    return {
      mode: "thumbprint",
      signtool,
      config: {
        certificateThumbprint: thumbprint,
        digestAlgorithm: digest,
        timestampUrl,
      },
    };
  }
  if (pfx.length > 0) {
    // The password stays in the environment: the config file only names the
    // wrapper, so a build log or a copied config cannot leak it.
    return {
      mode: "pfx",
      signtool,
      config: {
        signCommand: `"${process.execPath}" "${SIGN_WINDOWS_SCRIPT}" %1`,
      },
    };
  }
  return { mode: "none", signtool, config: {} };
}

/** A distribution build must be signed unless it was explicitly allowed not to be. */
export function assertDistributionReady(signing, options = {}) {
  if (signing.mode === "none" && options.allowUnsigned !== true) {
    throw new Error(
      "refusing to build a distribution installer without a signing certificate: " +
        "set NOVA_SIGN_CERT_THUMBPRINT or NOVA_SIGN_PFX (or pass --unsigned for a local build)"
    );
  }
}

/** The Tauri config override for a build (the signing configuration). */
export function tauriOverride(signing) {
  return { bundle: { windows: { ...signing.config } } };
}

/** `win32/x64` -> `windows-x86_64`, matching the runtime updater. */
export function platformKey(platform = process.platform, arch = process.arch) {
  const os = platform === "win32" ? "windows" : platform;
  const cpu = arch === "x64" ? "x86_64" : arch === "arm64" ? "aarch64" : arch;
  return `${os}-${cpu}`;
}

/**
 * Assembles the manifest from the built artifacts. `baseUrl` is the public
 * directory the artifacts are uploaded to.
 */
export function buildUpdateManifest({ version, notes = "", pubDate, artifacts, baseUrl }) {
  if (typeof baseUrl !== "string" || baseUrl.length === 0) {
    throw new Error("NOVA_UPDATE_BASE_URL is required to build the update manifest");
  }
  const platforms = {};
  for (const artifact of artifacts) {
    if (!fs.existsSync(artifact.file)) throw new Error(`artifact not found: ${artifact.file}`);
    const bytes = fs.readFileSync(artifact.file);
    platforms[artifact.platform] = {
      url: `${baseUrl.replace(/\/+$/, "")}/${encodeURIComponent(path.basename(artifact.file))}`,
      sha256: crypto.createHash("sha256").update(bytes).digest("hex"),
      size: bytes.byteLength,
    };
  }
  if (Object.keys(platforms).length === 0) throw new Error("no artifacts to publish");
  return {
    version,
    notes,
    pub_date: pubDate ?? new Date().toISOString(),
    platforms,
  };
}

/** The release signing key (`NOVA_UPDATE_SIGNING_KEY`) may be base64. */
export function decodeSigningKey(value) {
  if (typeof value !== "string" || value.length === 0) throw new Error("the signing key is empty");
  if (value.includes("BEGIN PRIVATE KEY")) return value;
  return Buffer.from(value, "base64").toString("utf-8");
}
