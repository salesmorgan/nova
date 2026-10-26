/**
 * F-76: the update channel.
 *
 * One signed JSON manifest describes the releases; the desktop app and the CLI
 * read it, verify the signature, compare versions and (optionally) download
 * the installer for this platform. Ed25519 over a canonical JSON payload keeps
 * the verification in Node's standard library - no updater plugin, no second
 * crypto stack.
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawn } from "node:child_process";

export interface UpdatePlatformEntry {
  /** Absolute URL of the installer (msi/nsis/exe/dmg/AppImage). */
  url: string;
  /** SHA-256 of the installer, lowercase hex. */
  sha256: string;
  /** Size in bytes (informational). */
  size?: number;
}

export interface UpdateManifest {
  version: string;
  notes?: string;
  pub_date?: string;
  platforms: Record<string, UpdatePlatformEntry>;
  /** Base64 Ed25519 signature over {@link canonicalUpdatePayload}. */
  signature?: string;
}

export interface UpdateCheck {
  available: boolean;
  currentVersion: string;
  version: string;
  platform: string;
  notes?: string;
  pubDate?: string;
  entry?: UpdatePlatformEntry;
}

/** `win32/x64` -> `windows-x86_64` (the manifest's platform key). */
export function updatePlatformKey(platform = process.platform, arch = process.arch): string {
  const os = platform === "win32" ? "windows" : platform === "darwin" ? "darwin" : platform === "linux" ? "linux" : platform;
  const cpu = arch === "x64" ? "x86_64" : arch === "arm64" ? "aarch64" : arch === "ia32" ? "i686" : arch;
  return `${os}-${cpu}`;
}

/**
 * The bytes the signature covers: a fixed field order, sorted platform keys,
 * and each platform entry in url/sha256/size order. Independent of JSON key
 * order, so a pretty-printer cannot invalidate a signature.
 */
export function canonicalUpdatePayload(manifest: Omit<UpdateManifest, "signature">): string {
  const platforms: Record<string, unknown> = {};
  for (const key of Object.keys(manifest.platforms).sort()) {
    const entry = manifest.platforms[key];
    platforms[key] = { url: entry.url, sha256: entry.sha256, size: entry.size ?? 0 };
  }
  return JSON.stringify({
    version: manifest.version,
    notes: manifest.notes ?? "",
    pub_date: manifest.pub_date ?? "",
    platforms,
  });
}

/** Parses and structurally validates a manifest (the signature is separate). */
export function parseUpdateManifest(input: string | unknown): UpdateManifest {
  let value: unknown = input;
  if (typeof input === "string") {
    try {
      value = JSON.parse(input);
    } catch (err) {
      throw new Error(`the update manifest is not JSON: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (value === null || typeof value !== "object") throw new Error("the update manifest must be an object");
  const manifest = value as UpdateManifest;
  if (typeof manifest.version !== "string" || manifest.version.length === 0) {
    throw new Error("the update manifest has no version");
  }
  if (manifest.platforms === null || typeof manifest.platforms !== "object" || Array.isArray(manifest.platforms)) {
    throw new Error("the update manifest has no platforms object");
  }
  for (const [key, entry] of Object.entries(manifest.platforms)) {
    if (entry === null || typeof entry !== "object") throw new Error(`the update manifest's '${key}' entry is not an object`);
    if (typeof entry.url !== "string" || !/^https?:\/\//i.test(entry.url)) {
      throw new Error(`the update manifest's '${key}' url must be http(s)`);
    }
    if (typeof entry.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(entry.sha256)) {
      throw new Error(`the update manifest's '${key}' sha256 is not a hex digest`);
    }
  }
  return manifest;
}

/**
 * Verifies the manifest signature. A manifest without a signature is refused
 * unless `allowUnsigned` is set explicitly (local development only).
 */
export function verifyUpdateManifest(
  manifest: UpdateManifest,
  publicKey: string,
  options: { allowUnsigned?: boolean } = {}
): void {
  if (typeof manifest.signature !== "string" || manifest.signature.length === 0) {
    if (options.allowUnsigned === true) return;
    throw new Error("the update manifest is not signed");
  }
  const { signature, ...unsigned } = manifest;
  const payload = Buffer.from(canonicalUpdatePayload(unsigned), "utf-8");
  const sig = Buffer.from(signature, "base64");
  const key = publicKey.includes("BEGIN PUBLIC KEY") ? publicKey : Buffer.from(publicKey, "base64").toString("utf-8");
  let ok = false;
  try {
    ok = crypto.verify(null, payload, key, sig);
  } catch (err) {
    throw new Error(`the update manifest signature could not be checked: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!ok) throw new Error("the update manifest signature is invalid");
}

/** Signs a manifest with an Ed25519 private key (PEM or base64 PKCS#8). */
export function signUpdateManifest(
  manifest: Omit<UpdateManifest, "signature">,
  privateKey: string
): UpdateManifest {
  const key = privateKey.includes("BEGIN PRIVATE KEY")
    ? privateKey
    : Buffer.from(privateKey, "base64").toString("utf-8");
  const payload = Buffer.from(canonicalUpdatePayload(manifest), "utf-8");
  const signature = crypto.sign(null, payload, key).toString("base64");
  return { ...manifest, signature };
}

/** Semver-ish comparison: numeric parts, a release outranks its prereleases. */
export function compareVersions(a: string, b: string): number {
  const split = (value: string): { nums: number[]; pre: string[] } => {
    const [core, pre = ""] = value.replace(/^v/i, "").split("-", 2);
    return {
      nums: core.split(".").map((part) => Number.parseInt(part, 10) || 0),
      pre: pre.length > 0 ? pre.split(".") : [],
    };
  };
  const left = split(a);
  const right = split(b);
  for (let i = 0; i < Math.max(left.nums.length, right.nums.length); i++) {
    const diff = (left.nums[i] ?? 0) - (right.nums[i] ?? 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  if (left.pre.length === 0 && right.pre.length === 0) return 0;
  if (left.pre.length === 0) return 1;
  if (right.pre.length === 0) return -1;
  for (let i = 0; i < Math.max(left.pre.length, right.pre.length); i++) {
    const l = left.pre[i];
    const r = right.pre[i];
    if (l === undefined) return -1;
    if (r === undefined) return 1;
    const ln = /^\d+$/.test(l) ? Number(l) : NaN;
    const rn = /^\d+$/.test(r) ? Number(r) : NaN;
    if (!Number.isNaN(ln) && !Number.isNaN(rn)) {
      if (ln !== rn) return ln > rn ? 1 : -1;
    } else if (l !== r) {
      return l > r ? 1 : -1;
    }
  }
  return 0;
}

export interface UpdateCheckOptions {
  manifestUrl: string;
  publicKey: string;
  currentVersion: string;
  platform?: string;
  allowUnsigned?: boolean;
  fetchImpl?: typeof fetch;
}

/** Fetches, verifies and evaluates the update manifest. */
export async function checkForUpdate(options: UpdateCheckOptions): Promise<UpdateCheck> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const res = await fetchImpl(options.manifestUrl);
  if (!res.ok) throw new Error(`the update manifest returned HTTP ${res.status}`);
  const manifest = parseUpdateManifest(await res.text());
  verifyUpdateManifest(manifest, options.publicKey, { allowUnsigned: options.allowUnsigned });
  const platform = options.platform ?? updatePlatformKey();
  const available = compareVersions(manifest.version, options.currentVersion) > 0;
  return {
    available,
    currentVersion: options.currentVersion,
    version: manifest.version,
    platform,
    notes: manifest.notes,
    pubDate: manifest.pub_date,
    entry: available ? manifest.platforms[platform] : undefined,
  };
}

/** Downloads an installer and verifies its SHA-256 before returning the path. */
export async function downloadUpdate(
  entry: UpdatePlatformEntry,
  directory = path.join(os.tmpdir(), "nova-updates"),
  options: { fetchImpl?: typeof fetch } = {}
): Promise<string> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const res = await fetchImpl(entry.url);
  if (!res.ok) throw new Error(`the installer returned HTTP ${res.status}`);
  const bytes = Buffer.from(await res.arrayBuffer());
  const digest = crypto.createHash("sha256").update(bytes).digest("hex");
  if (digest !== entry.sha256) {
    throw new Error(`the installer hash does not match (expected ${entry.sha256}, got ${digest})`);
  }
  fs.mkdirSync(directory, { recursive: true });
  const name = path.basename(new URL(entry.url).pathname).replace(/[^A-Za-z0-9._-]/g, "-") || "nova-update";
  const target = path.join(directory, name);
  fs.writeFileSync(target, bytes);
  return target;
}

/** The command that installs a downloaded artifact on this OS. */
export function updateInstallCommand(installerPath: string): { command: string; args: string[] } {
  if (process.platform === "win32") {
    if (/\.msi$/i.test(installerPath)) return { command: "msiexec", args: ["/i", installerPath] };
    return { command: installerPath, args: [] };
  }
  if (process.platform === "darwin") return { command: "open", args: [installerPath] };
  return { command: installerPath, args: [] };
}

/** Launches the installer detached, so the app can exit while it runs. */
export function applyUpdate(
  installerPath: string,
  options: { spawnImpl?: typeof spawn } = {}
): { command: string; args: string[] } {
  const plan = updateInstallCommand(installerPath);
  if (process.platform !== "win32" && /\.AppImage$/i.test(installerPath)) {
    fs.chmodSync(installerPath, 0o755);
  }
  const spawnImpl = options.spawnImpl ?? spawn;
  const child = spawnImpl(plan.command, plan.args, { detached: true, stdio: "ignore" });
  child.unref();
  return plan;
}

export interface UpdateCommandOptions {
  manifestUrl?: string;
  publicKey?: string;
  currentVersion: string;
  platform?: string;
  apply?: boolean;
  allowUnsigned?: boolean;
  directory?: string;
  fetchImpl?: typeof fetch;
  spawnImpl?: typeof spawn;
}

export interface UpdateCommandResult {
  exitCode: number;
  ok: boolean;
  check: UpdateCheck;
  installer?: string;
  installed?: { command: string; args: string[] };
}

/**
 * The `nova update` body: check, and when asked download + launch the
 * installer. The signature is always verified before a download starts.
 */
export async function updateCommandResult(options: UpdateCommandOptions): Promise<UpdateCommandResult> {
  if (!options.manifestUrl) throw new Error("no update manifest: pass --manifest or set NOVA_UPDATE_MANIFEST");
  if (!options.publicKey) throw new Error("no update public key: pass --public-key or set NOVA_UPDATE_PUBLIC_KEY");
  const check = await checkForUpdate({
    manifestUrl: options.manifestUrl,
    publicKey: options.publicKey,
    currentVersion: options.currentVersion,
    platform: options.platform,
    allowUnsigned: options.allowUnsigned,
    fetchImpl: options.fetchImpl,
  });
  if (!check.available || check.entry === undefined) {
    return { exitCode: 0, ok: true, check };
  }
  if (options.apply !== true) {
    return { exitCode: 0, ok: true, check };
  }
  const installer = await downloadUpdate(check.entry, options.directory, { fetchImpl: options.fetchImpl });
  const installed = applyUpdate(installer, { spawnImpl: options.spawnImpl });
  return { exitCode: 0, ok: true, check, installer, installed };
}

/** One human-readable block for the CLI. */
export function renderUpdateCheck(check: UpdateCheck, options: { applied?: boolean; installer?: string } = {}): string {
  const lines = [
    `Current version: ${check.currentVersion}`,
    `Latest version:  ${check.version} (${check.platform})`,
  ];
  if (!check.available) {
    lines.push("Nova is up to date.");
    return lines.join("\n");
  }
  lines.push(`Update available: ${check.version}`);
  if (check.notes) lines.push("", check.notes);
  if (check.entry === undefined) {
    lines.push("", `No installer is published for ${check.platform}.`);
    return lines.join("\n");
  }
  if (options.installer) lines.push("", `Downloaded: ${options.installer}`);
  if (options.applied) lines.push("The installer was started.");
  return lines.join("\n");
}
