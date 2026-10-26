#!/usr/bin/env node
/**
 * GAP-PKG-01 Phase 2: build the installer.
 *
 * 1. assemble the self-contained runtime (`scripts/package-runtime.mjs`),
 * 2. build the Tauri bundle with the signing config from the environment,
 * 3. verify the Authenticode signature when signed,
 * 4. assemble and sign `latest.json` when an update key is present.
 *
 * Usage: node scripts/build-installer.mjs [--unsigned] [--skip-runtime] [--notes <text>]
 *
 * Environment:
 *   NOVA_SIGN_CERT_THUMBPRINT | NOVA_SIGN_PFX (+ NOVA_SIGN_PFX_PASSWORD)
 *   NOVA_SIGNTOOL, NOVA_SIGN_TIMESTAMP_URL, NOVA_SIGN_DIGEST
 *   NOVA_UPDATE_SIGNING_KEY          Ed25519 key for the update manifest
 *   NOVA_UPDATE_BASE_URL             public directory for the artifacts
 *   NOVA_UPDATE_NOTES                release notes
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import {
  assertDistributionReady,
  buildUpdateManifest,
  decodeSigningKey,
  platformKey,
  signingConfigFromEnv,
  tauriOverride,
} from "./lib/signing.mjs";

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(here, "..");
const repoRoot = path.resolve(desktopRoot, "..", "..");

function parseArgs(argv) {
  const options = { unsigned: false, skipRuntime: false, notes: process.env.NOVA_UPDATE_NOTES ?? "" };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--unsigned") options.unsigned = true;
    else if (argv[i] === "--skip-runtime") options.skipRuntime = true;
    else if (argv[i] === "--notes") options.notes = argv[++i] ?? "";
  }
  return options;
}

function run(command, args, options = {}) {
  // On Windows the commands are .cmd shims (pnpm, signtool), so a shell is
  // needed - and with a shell every argument is re-parsed, so quote the ones
  // that carry a space (the repository's own path has one).
  const shell = process.platform === "win32";
  const quote = (value) => (shell && /\s/.test(value) ? `"${value}"` : value);
  const result = spawnSync(quote(command), args.map(quote), {
    cwd: options.cwd ?? desktopRoot,
    stdio: "inherit",
    shell,
    env: process.env,
  });
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(" ")} failed with exit ${result.status ?? result.signal}`);
  }
}

function artifacts() {
  const base = path.join(desktopRoot, "target", "release", "bundle");
  const found = [];
  for (const [dir, ext] of [["msi", ".msi"], ["nsis", ".exe"]]) {
    const full = path.join(base, dir);
    if (!fs.existsSync(full)) continue;
    for (const name of fs.readdirSync(full)) {
      if (name.toLowerCase().endsWith(ext)) found.push(path.join(full, name));
    }
  }
  return found;
}

function verifySignature(signing, files) {
  if (signing.mode === "none") return;
  for (const file of files) {
    run(signing.signtool, ["verify", "/pa", file]);
  }
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const signing = signingConfigFromEnv();
  assertDistributionReady(signing, { allowUnsigned: options.unsigned });
  process.stdout.write(`Signing mode: ${signing.mode}\n`);

  if (!options.skipRuntime) {
    run(process.execPath, [path.join(here, "package-runtime.mjs")], { cwd: repoRoot });
  }
  if (!fs.existsSync(path.join(desktopRoot, "runtime", "app", "nova-sidecar.cjs"))) {
    throw new Error("the runtime is missing: run scripts/package-runtime.mjs first");
  }

  const updaterKey = process.env.NOVA_UPDATE_SIGNING_KEY;
  if (updaterKey && !process.env.NOVA_UPDATE_BASE_URL) {
    throw new Error("NOVA_UPDATE_BASE_URL is required to build the update manifest");
  }
  const updateModule = path.join(repoRoot, "packages", "cli", "dist", "update.js");
  if (updaterKey && !fs.existsSync(updateModule)) {
    throw new Error("packages/cli/dist/update.js is missing: run `pnpm -r run build` first");
  }
  const override = tauriOverride(signing);
  const overrideFile = path.join(desktopRoot, "target", "installer-config.json");
  fs.mkdirSync(path.dirname(overrideFile), { recursive: true });
  fs.writeFileSync(overrideFile, `${JSON.stringify(override, null, 2)}\n`, "utf-8");

  run("pnpm", ["exec", "tauri", "build", "--config", overrideFile], { cwd: desktopRoot });

  const files = artifacts();
  if (files.length === 0) throw new Error("tauri build produced no installer");
  verifySignature(signing, files);
  process.stdout.write(`Installers: ${files.map((f) => path.relative(desktopRoot, f)).join(", ")}\n`);

  if (updaterKey) {
    const update = require(updateModule);
    const pkg = JSON.parse(fs.readFileSync(path.join(desktopRoot, "package.json"), "utf-8"));
    const unsigned = buildUpdateManifest({
      version: pkg.version,
      notes: options.notes,
      artifacts: files.map((file) => ({ file, platform: platformKey() })),
      baseUrl: process.env.NOVA_UPDATE_BASE_URL ?? "",
    });
    const signed = update.signUpdateManifest(unsigned, decodeSigningKey(updaterKey));
    const manifestFile = path.join(desktopRoot, "target", "release", "bundle", "latest.json");
    fs.writeFileSync(manifestFile, `${JSON.stringify(signed, null, 2)}\n`, "utf-8");
    process.stdout.write(`Update manifest: ${manifestFile}\n`);
  } else {
    process.stdout.write("Update manifest skipped: NOVA_UPDATE_SIGNING_KEY is not set.\n");
  }
}

try {
  main();
} catch (err) {
  process.stderr.write(`build-installer failed: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
}
