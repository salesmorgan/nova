#!/usr/bin/env node
/**
 * Signs an update manifest with the release key (F-76).
 *
 * Usage:
 *   node scripts/sign-update-manifest.mjs --in latest.json --key <pem|base64> [--out latest.json]
 *   node scripts/sign-update-manifest.mjs --in latest.json --key-env NOVA_UPDATE_SIGNING_KEY
 *
 * The manifest's canonical payload is defined in `@nova/cli/update`; the same
 * code verifies it in the app, so the two cannot drift.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { decodeSigningKey } from "./lib/signing.mjs";

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..", "..", "..");

function main() {
  const argv = process.argv.slice(2);
  let input = "";
  let output = "";
  let key = "";
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--in") input = argv[++i] ?? "";
    else if (argv[i] === "--out") output = argv[++i] ?? "";
    else if (argv[i] === "--key") key = argv[++i] ?? "";
    else if (argv[i] === "--key-env") key = process.env[argv[++i] ?? ""] ?? "";
    else throw new Error(`unknown option '${argv[i]}'`);
  }
  if (!input) throw new Error("--in <manifest> is required");
  if (!key) throw new Error("--key or --key-env is required");
  const manifest = JSON.parse(fs.readFileSync(input, "utf-8"));
  delete manifest.signature;
  const update = require(path.join(repoRoot, "packages", "cli", "dist", "update.js"));
  const signed = update.signUpdateManifest(manifest, decodeSigningKey(key));
  const target = output || input;
  fs.writeFileSync(target, `${JSON.stringify(signed, null, 2)}\n`, "utf-8");
  process.stdout.write(`Signed ${target} (${signed.version})\n`);
}

try {
  main();
} catch (err) {
  process.stderr.write(`sign-update-manifest failed: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
}
