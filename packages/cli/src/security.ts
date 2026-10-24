/**
 * GAP-SEC-03 — dependency and secret scanning for the development workflow.
 *
 * The scanner is deliberately dependency-free: a security tool that adds a
 * supply-chain risk of its own is not worth much.
 *
 * It never prints a secret. A finding names the rule, the file and the line
 * and carries a stable fingerprint of the value (a truncated SHA-256 digest),
 * so the same credential can be recognised across files without ever being
 * written to a log or a CI transcript.
 *
 * The findings are ordinary diagnostics, so they flow through the existing
 * `nova.toml` suppression machinery. A security or dependency finding can be
 * accepted, but only with a documented reason (DEP-2).
 */

import * as fs from "node:fs";
import * as path from "node:path";
import * as crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { DiagnosticCodes, applySuppressions, listDiagnosticCodes, loadSuppressions } from "@nova/diagnostics";
import type { Diagnostic, Severity } from "@nova/diagnostics";

/** A single secret-detection rule. */
export interface SecretRule {
  /** Stable identifier of the rule, shown in the finding. */
  id: string;
  /** The diagnostic code the rule reports. */
  code: string;
  severity: Severity;
  /**
   * The pattern to match. The first capture group is the secret itself; when
   * the pattern has no capture group, the whole match is the secret.
   */
  pattern: RegExp;
  /** Human readable name of the credential kind. */
  kind: string;
  /**
   * A catch-all rule. It only reports a value that no specific rule already
   * matched, so a known token format is not reported twice.
   */
  catchAll?: boolean;
}

/**
 * The rules are deliberately high-signal: a scanner that cries wolf gets
 * switched off, and a switched-off scanner protects nothing.
 */
export const SECRET_RULES: readonly SecretRule[] = Object.freeze([
  {
    id: "private-key",
    code: DiagnosticCodes.SEC_PRIVATE_KEY_FOUND,
    severity: "error",
    kind: "PEM private key",
    pattern: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY-----/g,
  },
  {
    id: "aws-access-key",
    code: DiagnosticCodes.SEC_SECRET_FOUND,
    severity: "error",
    kind: "AWS access key id",
    pattern: /\bAKIA[0-9A-Z]{16}\b/g,
  },
  {
    id: "aws-secret-key",
    code: DiagnosticCodes.SEC_SECRET_FOUND,
    severity: "error",
    kind: "AWS secret access key",
    pattern: /\baws_secret_access_key\s*[:=]\s*["']([A-Za-z0-9/+=]{40})["']/gi,
  },
  {
    id: "github-token",
    code: DiagnosticCodes.SEC_SECRET_FOUND,
    severity: "error",
    kind: "GitHub token",
    pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{36,255}|github_pat_[A-Za-z0-9_]{22,255})\b/g,
  },
  {
    id: "npm-token",
    code: DiagnosticCodes.SEC_SECRET_FOUND,
    severity: "error",
    kind: "npm access token",
    pattern: /\bnpm_[A-Za-z0-9]{36}\b/g,
  },
  {
    id: "slack-token",
    code: DiagnosticCodes.SEC_SECRET_FOUND,
    severity: "error",
    kind: "Slack token",
    pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  },
  {
    id: "google-api-key",
    code: DiagnosticCodes.SEC_SECRET_FOUND,
    severity: "error",
    kind: "Google API key",
    pattern: /\bAIza[0-9A-Za-z_-]{35}\b/g,
  },
  {
    id: "stripe-key",
    code: DiagnosticCodes.SEC_SECRET_FOUND,
    severity: "error",
    kind: "Stripe key",
    pattern: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/g,
  },
  {
    id: "openai-key",
    code: DiagnosticCodes.SEC_SECRET_FOUND,
    severity: "error",
    kind: "LLM provider key",
    pattern: /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{32,}\b/g,
  },
  {
    id: "jwt",
    code: DiagnosticCodes.SEC_SECRET_FOUND,
    severity: "error",
    kind: "JSON web token",
    pattern: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  },
  {
    id: "credential-url",
    code: DiagnosticCodes.SEC_CREDENTIAL_IN_URL,
    severity: "error",
    kind: "credential in a URL",
    pattern: /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@"]+:[^\s:/@"']+@[^\s/"']+/gi,
  },
  {
    id: "generic-secret",
    code: DiagnosticCodes.SEC_WEAK_SECRET_ASSIGNMENT,
    severity: "warning",
    kind: "possible secret",
    catchAll: true,
    pattern:
      /\b(?:api[_-]?key|apikey|secret|password|passwd|token|access[_-]?key|private[_-]?key|client[_-]?secret|auth[_-]?token)\b\s*[:=]\s*["']([^"'\s]{12,})["']/gi,
  },
  {
    id: "high-entropy-string",
    code: DiagnosticCodes.SEC_HIGH_ENTROPY_STRING,
    severity: "warning",
    kind: "high-entropy string (possible credential)",
    catchAll: true,
    // F-34: a quoted run of credential-alphabet characters. The entropy check
    // happens after the match: long random base64ish values score ~5+ bits per
    // character while ordinary words, hex ids (<= 4 bits/char) and English
    // prose stay far below the threshold.
    pattern: /["'`]([A-Za-z0-9/+_-]{18,}={0,3})["'`]/g,
  },
]);

/** Values that look like a secret but are obvious placeholders. */
const PLACEHOLDER_VALUES = [
  "example",
  "changeme",
  "change-me",
  "your-",
  "your_",
  "my-",
  "placeholder",
  "redacted",
  "xxxxxxxx",
  "todo",
  "fixme",
  "dummy",
  "sample",
  "insert",
  "replace",
  "<",
  "${",
  "{{",
  "process.env",
  "env.",
  "undefined",
  "null",
  "none",
];

function isPlaceholder(value: string): boolean {
  const lower = value.toLowerCase();
  return PLACEHOLDER_VALUES.some((marker) => lower.includes(marker));
}

// ---------------------------------------------------------------------------
// F-34: entropy scoring and the per-project secret allowlist
// ---------------------------------------------------------------------------

/**
 * The Shannon entropy of a string, in bits per character (F-34).
 *
 * A credential-alphabet string can encode at most 6 bits per character
 * (log2(64)); random values score close to that, human-authored text stays
 * around 2-4 and structured ids (hex) sit at or below 4.
 */
export function shannonEntropyBits(value: string): number {
  if (!value) return 0;
  const counts = new Map<string, number>();
  for (const char of value) {
    counts.set(char, (counts.get(char) ?? 0) + 1);
  }
  let bits = 0;
  for (const count of counts.values()) {
    const p = count / value.length;
    bits -= p * Math.log2(p);
  }
  return bits;
}

/** The thresholds of the entropy rule (F-34). Kept exported for the tests. */
export const ENTROPY_RULE = {
  /** Short candidates carry too little information to be a key. */
  minLength: 18,
  /** Random credential-alphabet strings score ~5 bits/char; prose < 4.5. */
  minBitsPerChar: 4.25,
} as const;

function passesEntropyRule(value: string): boolean {
  if (value.length < ENTROPY_RULE.minLength) return false;
  if (isPlaceholder(value)) return false;
  const upper = /[A-Z]/.test(value);
  const lower = /[a-z]/.test(value);
  const other = /[^A-Za-z]/.test(value);
  // Real keys mix at least two character classes; a run of one class is
  // almost never a credential.
  if (Number(upper) + Number(lower) + Number(other) < 2) return false;
  return shannonEntropyBits(value) >= ENTROPY_RULE.minBitsPerChar;
}

/** Allowlist entries live here; the format mirrors nova.toml's suppressions. */
export const SECURITY_ALLOWLIST_FILE = "nova.security.toml";

/** One accepted secret of the project (F-34). */
export interface SecretAllowlistEntry {
  /** The `sha256:xxxxxxxxxxxx` fingerprint of the accepted value (preferred). */
  fingerprint?: string;
  /** A regular expression matched against the accepted value. */
  pattern?: string;
  /** Why this value is accepted (the same ask as the nova.toml suppressions). */
  reason?: string;
  /** An ISO date: after it the entry stops accepting (an accepted secret must not live forever). */
  expires?: string;
}

export interface SecretAllowlist {
  entries: SecretAllowlistEntry[];
  problems: string[];
}

/**
 * Read the project's secret allowlist (`nova.security.toml`).
 *
 * A missing file is an empty allowlist; a malformed file is reported, never
 * thrown - a scanner that cannot parse its config must not go silent.
 */
export function loadSecretAllowlist(projectDir: string): SecretAllowlist {
  const file = path.join(path.resolve(projectDir), SECURITY_ALLOWLIST_FILE);
  const allowlist: SecretAllowlist = { entries: [], problems: [] };
  if (!fs.existsSync(file)) return allowlist;
  // The TOML loader of the toolchain (no new dependency).
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  let parsed: Record<string, unknown>;
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { parse } = require("smol-toml") as { parse: (text: string) => Record<string, unknown> };
    parsed = parse(fs.readFileSync(file, "utf-8")) as Record<string, unknown>;
  } catch (err) {
    allowlist.problems.push(
      `Could not parse ${SECURITY_ALLOWLIST_FILE}: ${err instanceof Error ? err.message : String(err)}`
    );
    return allowlist;
  }
  const rawEntries = parsed["secret-allowlist"];
  if (!Array.isArray(rawEntries)) return allowlist;
  for (const raw of rawEntries as Record<string, unknown>[]) {
    const entry: SecretAllowlistEntry = {
      fingerprint: typeof raw.fingerprint === "string" ? raw.fingerprint : undefined,
      pattern: typeof raw.pattern === "string" ? raw.pattern : undefined,
      reason: typeof raw.reason === "string" ? raw.reason : undefined,
      expires: typeof raw.expires === "string" ? raw.expires : undefined,
    };
    if (!entry.fingerprint && !entry.pattern) {
      allowlist.problems.push(
        `${SECURITY_ALLOWLIST_FILE}: an allowlist entry needs a fingerprint (sha256:…) or a pattern.`
      );
      continue;
    }
    if (entry.fingerprint && !/^(sha256:)?[0-9a-f]{6,64}$/.test(entry.fingerprint)) {
      allowlist.problems.push(
        `${SECURITY_ALLOWLIST_FILE}: '${entry.fingerprint}' is not a sha256 value fingerprint.`
      );
      continue;
    }
    if (entry.pattern) {
      try {
        new RegExp(entry.pattern);
      } catch (err) {
        allowlist.problems.push(
          `${SECURITY_ALLOWLIST_FILE}: pattern '${entry.pattern}' is not a valid regex: ${
            err instanceof Error ? err.message : String(err)
          }`
        );
        continue;
      }
    }
    allowlist.entries.push(entry);
  }
  return allowlist;
}

/** Is this value accepted by the allowlist? (Unused/expired entries do not accept.) */
function isAllowlistedValue(
  allowlist: SecretAllowlist,
  value: string,
  fingerprint: string
): boolean {
  for (const entry of allowlist.entries) {
    if (entry.expires) {
      const at = Date.parse(entry.expires);
      if (Number.isFinite(at) && at < Date.now()) continue;
    }
    // An accepted value may be recorded by fingerprint or by pattern.
    if (entry.fingerprint) {
      const entryFp = entry.fingerprint.replace(/^sha256:/, "");
      if (fingerprint.includes(entryFp) || entryFp.includes(fingerprint)) return true;
    }
    if (entry.pattern) {
      try {
        if (new RegExp(entry.pattern).test(value)) return true;
      } catch {
        // already reported by the loader; treat as not accepting
      }
    }
  }
  return false;
}

/** Directories that never contain the developer's own code. */
const IGNORED_DIRECTORIES = new Set([
  "node_modules",
  ".git",
  ".pnpm-store",
  ".nova",
  "dist",
  "build",
  "coverage",
  "target",
  "out",
  ".next",
  ".cache",
]);

/** File names that hold credentials by convention. */
const SENSITIVE_FILE_NAMES = new Set([
  ".env",
  ".env.local",
  ".env.development",
  ".env.production",
  ".npmrc",
  ".pypirc",
  ".netrc",
  "id_rsa",
  "id_dsa",
  "id_ecdsa",
  "id_ed25519",
]);

/** Extensions that are worth scanning for secrets. */
const TEXT_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".json",
  ".jsonc",
  ".md",
  ".mdx",
  ".txt",
  ".yml",
  ".yaml",
  ".toml",
  ".ini",
  ".cfg",
  ".conf",
  ".properties",
  ".env",
  ".sh",
  ".bash",
  ".zsh",
  ".ps1",
  ".bat",
  ".cmd",
  ".py",
  ".rb",
  ".go",
  ".rs",
  ".java",
  ".kt",
  ".cs",
  ".php",
  ".sql",
  ".html",
  ".css",
  ".scss",
  ".nv",
  ".xml",
  ".pem",
  ".key",
  ".p12",
  ".pfx",
  ".crt",
]);

/** Files larger than this are not scanned (they are data, not source). */
const DEFAULT_MAX_FILE_BYTES = 512 * 1024;

/** A stable, non-reversible fingerprint of a secret. */
export function fingerprintOf(value: string): string {
  return crypto.createHash("sha256").update(value, "utf-8").digest("hex").slice(0, 12);
}

function isTextFile(filePath: string): boolean {
  const base = path.basename(filePath);
  if (SENSITIVE_FILE_NAMES.has(base)) return true;
  if (base.endsWith(".env") || base.startsWith(".env.")) return true;
  const ext = path.extname(base).toLowerCase();
  if (ext === "") return false;
  return TEXT_EXTENSIONS.has(ext);
}

function looksBinary(buffer: Buffer): boolean {
  const end = Math.min(buffer.length, 8000);
  for (let i = 0; i < end; i++) {
    if (buffer[i] === 0) return true;
  }
  return false;
}

/** Every file of the tree that is worth scanning, as absolute paths. */
export function collectScannableFiles(
  projectDir: string,
  options: { maxFileBytes?: number } = {}
): string[] {
  const maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  const root = path.resolve(projectDir);
  const files: string[] = [];

  const walk = (dir: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (IGNORED_DIRECTORIES.has(entry.name)) continue;
        walk(full);
        continue;
      }
      if (!entry.isFile()) continue;
      if (!isTextFile(full)) continue;
      try {
        const stat = fs.statSync(full);
        if (stat.size > maxFileBytes) continue;
      } catch {
        continue;
      }
      files.push(full);
    }
  };

  walk(root);
  return files.sort();
}

export interface ScanSecretsOptions {
  maxFileBytes?: number;
  /** The per-project allowlist already loaded by the caller (F-34). */
  allowlist?: SecretAllowlist;
}

/**
 * Scan the tree for credentials.
 *
 * The value of a finding is never included: only the rule, the file, the line
 * and the fingerprint are reported. Entries of the project's allowlist
 * (`nova.security.toml`, F-34) are excluded from the findings and counted
 * separately.
 */
export function scanSecrets(projectDir: string, options: ScanSecretsOptions = {}): Diagnostic[] {
  return scanSecretsWithAllowlist(projectDir, options).findings;
}

export interface ScanSecretsResult {
  /** The reported findings: allowlisted values are excluded. */
  findings: Diagnostic[];
  /** The allowlist entries that accepted a finding, as `rule:relative:sha256:xxxxxxxxxxxx` refs. */
  allowlisted: string[];
}

export function scanSecretsWithAllowlist(
  projectDir: string,
  options: ScanSecretsOptions = {}
): ScanSecretsResult {
  const root = path.resolve(projectDir);
  const allowlist = options.allowlist ?? loadSecretAllowlist(root);
  const findings: Diagnostic[] = [];
  const allowlisted: string[] = [];
  const files = collectScannableFiles(root, options);

  for (const file of files) {
    let content: string;
    try {
      const buffer = fs.readFileSync(file);
      if (looksBinary(buffer)) continue;
      content = buffer.toString("utf-8");
    } catch {
      continue;
    }

    const relative = path.relative(root, file).split(path.sep).join("/");
    const lines = content.split(/\r?\n/);
    // The ranges the specific rules already claimed: the catch-all rule must
    // not report the same value a second time.
    const claimed: Array<[number, number]> = [];

    // The specific rules first, the catch-all rule last.
    const orderedRules = [...SECRET_RULES].sort((a, b) =>
      a.catchAll === b.catchAll ? 0 : a.catchAll === true ? 1 : -1
    );

    for (const rule of orderedRules) {
      // A fresh regex per file: the shared ones carry the `lastIndex` state.
      const pattern = new RegExp(rule.pattern.source, rule.pattern.flags);
      let match: RegExpExecArray | null;
      while ((match = pattern.exec(content)) !== null) {
        if (match[0].length === 0) {
          pattern.lastIndex++;
          continue;
        }
        const start = match.index;
        const end = start + match[0].length;
        if (rule.catchAll === true && claimed.some(([from, to]) => start < to && end > from)) {
          continue;
        }
        claimed.push([start, end]);

        const secret = match[1] ?? match[0];
        const fp = fingerprintOf(secret);
        const line = content.slice(0, start).split(/\r?\n/).length;
        if (rule.id === "generic-secret" && isPlaceholder(secret)) continue;
        // F-34: the entropy rule only accepts long, high-entropy, mixed
        // charset values; everything else is ordinary prose or an id.
        if (rule.id === "high-entropy-string" && !passesEntropyRule(secret)) continue;
        // F-34: a value the project explicitly accepted is not a finding.
        if (isAllowlistedValue(allowlist, secret, fp)) {
          allowlisted.push(`fp:secret:${rule.id}:${relative}:${line}:${fp}`);
          continue;
        }

        findings.push(
          makeFinding({
            code: rule.code,
            severity: rule.severity,
            title: `${rule.kind} found`,
            message:
              `A ${rule.kind} was found in '${relative}' (line ${line}). ` +
              `Fingerprint: sha256:${fingerprintOf(secret)}. The value is not shown.`,
            uri: relative,
            line,
            fingerprint: `fp:secret:${rule.id}:${relative}:${line}:${fingerprintOf(secret)}`,
            tags: ["security"],
          })
        );
      }
    }
  }

  return { findings, allowlisted };
}

function makeFinding(options: {
  code: string;
  severity: Severity;
  title: string;
  message: string;
  uri: string;
  line?: number;
  fingerprint: string;
  tags?: Diagnostic["tags"];
}): Diagnostic {
  return {
    id: `sec-${options.fingerprint}`,
    code: options.code,
    severity: options.severity,
    impact: options.severity === "error" ? "blocking" : "advisory",
    recovery: "needs-user-action",
    title: options.title,
    message: options.message,
    origin: "nova-security",
    phase: "security-scan",
    fingerprint: options.fingerprint,
    primary: { uri: options.uri, start: 0, end: 0 },
    tags: options.tags,
    projectRevision: 0,
  };
}

/** Every package.json of the workspace (the root and its packages). */
export function collectPackageManifests(projectDir: string): Array<{ path: string; json: any }> {
  const root = path.resolve(projectDir);
  const found: Array<{ path: string; json: any }> = [];

  const readManifest = (file: string): void => {
    try {
      const json = JSON.parse(fs.readFileSync(file, "utf-8"));
      found.push({ path: path.relative(root, file).split(path.sep).join("/"), json });
    } catch {
      // A malformed manifest is a project error, not a security finding.
    }
  };

  const rootManifest = path.join(root, "package.json");
  if (fs.existsSync(rootManifest)) readManifest(rootManifest);

  const packagesDir = path.join(root, "packages");
  if (fs.existsSync(packagesDir)) {
    for (const entry of fs.readdirSync(packagesDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const manifest = path.join(packagesDir, entry.name, "package.json");
      if (fs.existsSync(manifest)) readManifest(manifest);
    }
  }

  return found;
}

/** A dependency spec that is not an exact registry version. */
function isUnpinned(spec: string): boolean {
  if (spec.startsWith("workspace:")) return false;
  if (spec.startsWith("link:") || spec.startsWith("file:")) return false;
  if (spec === "*" || spec === "latest" || spec === "") return true;
  // An exact version is `1.2.3` (optionally with a build suffix).
  return !/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(spec);
}

/** The install scripts of a dependency, read from its installed manifest. */
function installScriptsOf(projectDir: string, dependency: string): string[] {
  const manifest = path.join(path.resolve(projectDir), "node_modules", dependency, "package.json");
  if (!fs.existsSync(manifest)) return [];
  try {
    const json = JSON.parse(fs.readFileSync(manifest, "utf-8"));
    const scripts = json.scripts ?? {};
    return ["preinstall", "install", "postinstall"].filter((name) =>
      typeof scripts[name] === "string"
    );
  } catch {
    return [];
  }
}

/**
 * Check the dependencies of the project: unpinned versions, install scripts
 * and lockfile entries without an integrity hash.
 */
export function scanDependencies(projectDir: string): Diagnostic[] {
  const root = path.resolve(projectDir);
  const findings: Diagnostic[] = [];

  for (const manifest of collectPackageManifests(root)) {
    const dependencies: Array<[string, string]> = [];
    for (const field of [
      "dependencies",
      "devDependencies",
      "optionalDependencies",
      "peerDependencies",
    ]) {
      const block = manifest.json?.[field];
      if (!block || typeof block !== "object") continue;
      for (const [name, spec] of Object.entries(block)) {
        if (typeof spec === "string") dependencies.push([name, spec]);
      }
    }

    for (const [name, spec] of dependencies) {
      if (isUnpinned(spec)) {
        findings.push(
          makeFinding({
            code: DiagnosticCodes.DEP_UNPINNED_DEPENDENCY,
            severity: "warning",
            title: "Dependency is not pinned",
            message:
              `'${name}' is declared as '${spec}' in '${manifest.path}'. ` +
              `The installed code is therefore not determined by the manifest alone.`,
            uri: manifest.path,
            fingerprint: `fp:dep-unpinned:${manifest.path}:${name}`,
            tags: ["security"],
          })
        );
      }

      const scripts = installScriptsOf(path.dirname(path.join(root, manifest.path)), name);
      if (scripts.length > 0) {
        findings.push(
          makeFinding({
            code: DiagnosticCodes.DEP_INSTALL_SCRIPT,
            severity: "warning",
            title: "Dependency runs an install script",
            message:
              `'${name}' declares the install script(s) ${scripts.join(", ")}, ` +
              `which run with the developer's privileges during installation.`,
            uri: manifest.path,
            fingerprint: `fp:dep-install-script:${manifest.path}:${name}`,
            tags: ["security"],
          })
        );
      }
    }
  }

  findings.push(...scanLockfileIntegrity(root));

  return findings;
}

/**
 * Every resolved package of the lockfile must carry an integrity hash,
 * otherwise a tampered tarball could not be detected.
 */
export function scanLockfileIntegrity(projectDir: string): Diagnostic[] {
  const root = path.resolve(projectDir);
  const lockfiles = ["pnpm-lock.yaml", "package-lock.json", "yarn.lock"];
  const findings: Diagnostic[] = [];

  for (const name of lockfiles) {
    const file = path.join(root, name);
    if (!fs.existsSync(file)) continue;
    let content: string;
    try {
      content = fs.readFileSync(file, "utf-8");
    } catch {
      continue;
    }

    if (name === "pnpm-lock.yaml") {
      findings.push(...scanPnpmLockfile(root, content));
    } else if (name === "package-lock.json") {
      findings.push(...scanNpmLockfile(root, content));
    }
  }

  return findings;
}

function scanPnpmLockfile(root: string, content: string): Diagnostic[] {
  const findings: Diagnostic[] = [];
  const lines = content.split(/\r?\n/);
  let inPackages = false;
  let current: string | undefined;
  let currentResolution = "";
  let sawResolution = false;

  const flush = (): void => {
    if (current === undefined) return;
    // Only an entry with a resolution line is a resolved package. The other
    // sections of the lockfile (e.g. `snapshots`) list entries too, but they
    // have no tarball and therefore no integrity hash.
    if (sawResolution) {
      // A workspace link or a local directory has no registry tarball and
      // therefore no integrity hash - that is not a finding.
      const isLink =
        currentResolution.includes("link:") || currentResolution.includes("directory:");
      if (!isLink && !currentResolution.includes("integrity:")) {
        findings.push(
          makeFinding({
            code: DiagnosticCodes.DEP_MISSING_INTEGRITY,
            severity: "error",
            title: "Lockfile entry without an integrity hash",
            message:
              `'${current}' is resolved in 'pnpm-lock.yaml' without an integrity hash, ` +
              `so a tampered tarball could not be detected.`,
            uri: "pnpm-lock.yaml",
            fingerprint: `fp:dep-integrity:pnpm:${current}`,
            tags: ["security"],
          })
        );
      }
    }
    current = undefined;
    currentResolution = "";
    sawResolution = false;
  };

  for (const line of lines) {
    if (/^[a-zA-Z]/.test(line)) {
      // A top-level key ends the previous section.
      flush();
      inPackages = line.startsWith("packages:");
      continue;
    }
    if (!inPackages) continue;

    const entry = line.match(/^ {2}'?(.+?)'?:\s*$/);
    if (entry) {
      flush();
      current = entry[1];
      continue;
    }
    const resolution = line.match(/^ {4}resolution:\s*(.+)$/);
    if (resolution && current !== undefined) {
      currentResolution = resolution[1];
      sawResolution = true;
    }
  }
  flush();

  return findings;
}

function scanNpmLockfile(root: string, content: string): Diagnostic[] {
  const findings: Diagnostic[] = [];
  let lock: any;
  try {
    lock = JSON.parse(content);
  } catch {
    return findings;
  }
  const packages = lock?.packages;
  if (!packages || typeof packages !== "object") return findings;
  for (const [location, entry] of Object.entries<any>(packages)) {
    if (!entry || typeof entry !== "object") continue;
    if (location === "") continue; // the root project
    if (entry.link === true) continue; // a workspace link
    if (typeof entry.integrity === "string") continue;
    findings.push(
      makeFinding({
        code: DiagnosticCodes.DEP_MISSING_INTEGRITY,
        severity: "error",
        title: "Lockfile entry without an integrity hash",
        message:
          `'${location}' is resolved in 'package-lock.json' without an integrity hash, ` +
          `so a tampered tarball could not be detected.`,
        uri: "package-lock.json",
        fingerprint: `fp:dep-integrity:npm:${location}`,
        tags: ["security"],
      })
    );
  }
  return findings;
}

/**
 * How to run the package manager.
 *
 * On Windows `pnpm` is a `.cmd` shim, and Node refuses to run a `.cmd`
 * without a shell (the fix for the Windows argument injection) - so pnpm's
 * own entry script is run with node instead. That keeps the command line free
 * of a shell, which is the whole point of the audit.
 */
function pnpmCommand(): { command: string; prefixArgs: string[] } {
  const candidates: string[] = [];
  const execPath = process.env.npm_execpath;
  if (execPath && /pnpm/i.test(execPath)) candidates.push(execPath);
  if (process.platform === "win32") {
    const appData = process.env.APPDATA;
    if (appData) {
      const bin = path.join(appData, "npm", "node_modules", "pnpm", "bin");
      candidates.push(path.join(bin, "pnpm.cjs"), path.join(bin, "pnpm.mjs"));
    }
  }
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return { command: process.execPath, prefixArgs: [candidate] };
    }
  }
  // On POSIX `pnpm` is an executable script, so it can be run directly.
  return { command: "pnpm", prefixArgs: [] };
}

/**
 * Run the dependency audit of the package manager (needs the network).
 *
 * The audit is advisory: when it cannot run, the scan reports that it was
 * skipped instead of pretending the dependencies are fine.
 */
export function scanDependencyAudit(projectDir: string): {
  findings: Diagnostic[];
  skipped?: string;
} {  const root = path.resolve(projectDir);
  const findings: Diagnostic[] = [];

  let raw: string;
  const pnpm = pnpmCommand();
  try {
    raw = execFileSync(pnpm.command, [...pnpm.prefixArgs, "audit", "--json"], {
      cwd: root,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 120000,
    });
  } catch (err: any) {
    const stderr = String(err?.stderr ?? "").trim();
    // A non-zero exit with a JSON body is how pnpm reports advisories.
    if (!err?.stdout) {
      return { findings, skipped: stderr ? stderr.split(/\r?\n/)[0] : "the audit could not run" };
    }
    raw = String(err.stdout);
  }

  let report: any;
  try {
    report = JSON.parse(raw);
  } catch {
    return { findings, skipped: "the audit output could not be parsed" };
  }

  const advisories = report?.advisories;
  if (advisories && typeof advisories === "object") {
    for (const [id, advisory] of Object.entries<any>(advisories)) {
      const module = advisory?.module_name ?? "a dependency";
      const severity = advisory?.severity === "critical" || advisory?.severity === "high" ? "error" : "warning";
      findings.push(
        makeFinding({
          code: DiagnosticCodes.DEP_ADVISORY,
          severity: severity as Severity,
          title: "Dependency advisory",
          message:
            `'${module}' is affected by advisory ${id} (${advisory?.severity ?? "unknown"} severity). ` +
            `The advisory text is not logged.`,
          uri: "package.json",
          fingerprint: `fp:dep-advisory:${id}:${module}`,
          tags: ["security"],
        })
      );
    }
    return { findings };
  }

  const vulnerabilities = report?.metadata?.vulnerabilities;
  if (vulnerabilities && typeof vulnerabilities === "object") {
    const total = Object.values<any>(vulnerabilities).reduce((sum, n) => sum + (Number(n) || 0), 0);
    if (total > 0) {
      findings.push(
        makeFinding({
          code: DiagnosticCodes.DEP_ADVISORY,
          severity: "error",
          title: "Dependency advisories",
          message: `The dependency audit reported ${total} advisory finding(s).`,
          uri: "package.json",
          fingerprint: `fp:dep-advisory:total:${total}`,
          tags: ["security"],
        })
      );
    }
    return { findings };
  }

  return { findings, skipped: "the audit reported no advisories in an unknown format" };
}

export interface SecurityScanOptions {
  /** Run only the secret scan. */
  secrets?: boolean;
  /** Run only the dependency scan. */
  dependencies?: boolean;
  /** Also run the package manager's audit (needs the network). */
  audit?: boolean;
}

export interface SecurityScanResult {
  /** The findings that are still reported (after the suppressions). */
  findings: Diagnostic[];
  /** Every finding the scan produced, before the suppressions. */
  rawFindings: Diagnostic[];
  /** Codes that were silenced by a documented suppression. */
  suppressed: string[];
  /** Codes whose suppression was rejected (kept, and reported). */
  rejected: string[];
  /** Codes whose suppression has expired. */
  expired: string[];
  /** Problems with the suppression config. */
  problems: string[];
  /** How many files were scanned for secrets. */
  scannedFiles: number;
  /** F-34: secret values the project accepted in nova.security.toml. */
  allowlisted: string[];
  /** Set when the dependency audit could not run. */
  auditSkipped?: string;
}

/**
 * Run the security scan of a directory.
 *
 * The findings pass through the `nova.toml` suppressions, so a finding can be
 * accepted - but only with a documented reason (DEP-2).
 */
export function runSecurityScan(
  projectDir: string,
  options: SecurityScanOptions = {}
): SecurityScanResult {
  const root = path.resolve(projectDir);
  const runSecrets = options.secrets === true || options.dependencies !== true;
  const runDependencies = options.dependencies === true || options.secrets !== true;

  const rawFindings: Diagnostic[] = [];
  const allowlisted: string[] = [];
  const allowlistProblems: string[] = [];
  let scannedFiles = 0;
  let auditSkipped: string | undefined;

  if (runSecrets) {
    const files = collectScannableFiles(root);
    scannedFiles = files.length;
    // F-34: the project's allowlist is part of the secret scan pipeline.
    const allowlist = loadSecretAllowlist(root);
    allowlistProblems.push(...allowlist.problems);
    const secretScan = scanSecretsWithAllowlist(root, { allowlist });
    rawFindings.push(...secretScan.findings);
    for (const ref of secretScan.allowlisted) allowlisted.push(ref);
  }

  if (runDependencies) {
    rawFindings.push(...scanDependencies(root));
    if (options.audit === true) {
      const audit = scanDependencyAudit(root);
      rawFindings.push(...audit.findings);
      auditSkipped = audit.skipped;
    }
  }

  const suppressionConfig = loadSuppressions(root);
  const suppressionResult = applySuppressions(rawFindings, suppressionConfig, {
    catalogCodes: new Set(listDiagnosticCodes().map((info) => info.code)),
  });

  return {
    findings: suppressionResult.diagnostics,
    rawFindings,
    suppressed: [...new Set(suppressionResult.silenced)],
    rejected: [...new Set(suppressionResult.rejected)],
    expired: [...new Set(suppressionResult.expired)],
    problems: [
      ...suppressionConfig.problems,
      ...suppressionConfig.unknownCodes.map((code) => `Unknown code in nova.toml: ${code}`),
      ...allowlistProblems,
    ],
    scannedFiles,
    allowlisted,
    auditSkipped,
  };
}
