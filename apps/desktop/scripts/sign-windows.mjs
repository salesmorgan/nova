#!/usr/bin/env node
/**
 * The Windows signing wrapper (F-76).
 *
 * Tauri invokes `signCommand` with the artifact as `%1`. The certificate (a
 * PFX file or its base64 content) and its password stay in the environment,
 * so the generated Tauri config never holds a secret.
 *
 * Certificate modes (checked in order, fail closed when none applies):
 *   NOVA_SIGN_CERT_THUMBPRINT  sign from the certificate store (a self-hosted
 *                              runner; `/sha1`)
 *   NOVA_SIGN_PFX              a path to a PFX file, or its base64 content
 *                              (hosted runners; decoded into a temp file)
 *   + NOVA_SIGN_PFX_PASSWORD   the PFX password, when the PFX has one
 *
 * Environment: NOVA_SIGN_CERT_THUMBPRINT, NOVA_SIGN_PFX, NOVA_SIGN_PFX_PASSWORD,
 *              NOVA_SIGNTOOL, NOVA_SIGN_TIMESTAMP_URL, NOVA_SIGN_DIGEST
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";

const file = process.argv[2];
if (!file) {
  process.stderr.write("sign-windows: no artifact path was passed\n");
  process.exit(1);
}
const signtool = process.env.NOVA_SIGNTOOL ?? "signtool";
const digest = process.env.NOVA_SIGN_DIGEST ?? "sha256";
const timestampUrl = process.env.NOVA_SIGN_TIMESTAMP_URL ?? "http://timestamp.digicert.com";
const thumbprint = process.env.NOVA_SIGN_CERT_THUMBPRINT?.trim();

/** The base64 of a PFX: only base64 characters, and long enough for a DER PKCS#12 blob. */
function isBase64Pfx(value) {
  return /^[A-Za-z0-9+/=\r\n]+$/.test(value) && value.length > 256;
}

function rmTemp(pfxPath) {
  try {
    fs.rmSync(pfxPath, { force: true });
  } catch {
    /* removing the temp file is best effort */
  }
}

// The certificate argument: a thumbprint chooses from the store, a PFX (path
// or base64) is a file signtool can read.
let certArgs = [];
let pfxPassword = "";
if (thumbprint) {
  certArgs = ["/sha1", thumbprint];
} else {
  const pfx = process.env.NOVA_SIGN_PFX;
  if (!pfx) {
    process.stderr.write(
      "sign-windows: no certificate was given (set NOVA_SIGN_CERT_THUMBPRINT or NOVA_SIGN_PFX)\n"
    );
    process.exit(1);
  }
  pfxPassword = process.env.NOVA_SIGN_PFX_PASSWORD ?? "";
  if (fs.existsSync(pfx)) {
    certArgs = ["/f", pfx];
  } else if (isBase64Pfx(pfx)) {
    // A hosted runner has the PFX as a secret: write it once for signtool.
    const decoded = path.join(os.tmpdir(), `nova-sign-${process.pid}.pfx`);
    fs.writeFileSync(decoded, Buffer.from(pfx, "base64"));
    process.on("exit", () => rmTemp(decoded));
    certArgs = ["/f", decoded];
  } else {
    process.stderr.write(
      `sign-windows: NOVA_SIGN_PFX is neither a file nor base64 PFX content: ${pfx}\n`
    );
    process.exit(1);
  }
}

const args = [
  "sign",
  "/fd",
  digest,
  ...certArgs,
  ...(pfxPassword ? ["/p", pfxPassword] : []),
  "/tr",
  timestampUrl,
  "/td",
  digest,
  file,
];
const result = spawnSync(signtool, args, { stdio: "inherit" });
process.exit(result.status ?? 1);
