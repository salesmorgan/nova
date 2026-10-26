#!/usr/bin/env node
/**
 * The Windows signing wrapper (F-76).
 *
 * Tauri invokes `signCommand` with the artifact as `%1`. The PFX path and its
 * password stay in the environment, so the generated Tauri config never holds
 * a secret.
 *
 * Environment: NOVA_SIGN_PFX, NOVA_SIGN_PFX_PASSWORD, NOVA_SIGNTOOL,
 *              NOVA_SIGN_TIMESTAMP_URL, NOVA_SIGN_DIGEST
 */

import { spawnSync } from "node:child_process";

const file = process.argv[2];
if (!file) {
  process.stderr.write("sign-windows: no artifact path was passed\n");
  process.exit(1);
}
const pfx = process.env.NOVA_SIGN_PFX;
if (!pfx) {
  process.stderr.write("sign-windows: NOVA_SIGN_PFX is not set\n");
  process.exit(1);
}
const signtool = process.env.NOVA_SIGNTOOL ?? "signtool";
const digest = process.env.NOVA_SIGN_DIGEST ?? "sha256";
const timestampUrl = process.env.NOVA_SIGN_TIMESTAMP_URL ?? "http://timestamp.digicert.com";

const args = [
  "sign",
  "/fd",
  digest,
  "/f",
  pfx,
  ...(process.env.NOVA_SIGN_PFX_PASSWORD ? ["/p", process.env.NOVA_SIGN_PFX_PASSWORD] : []),
  "/tr",
  timestampUrl,
  "/td",
  digest,
  file,
];
const result = spawnSync(signtool, args, { stdio: "inherit" });
process.exit(result.status ?? 1);
