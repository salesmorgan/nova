#!/usr/bin/env node
/**
 * Generates the Ed25519 key pair that signs `latest.json` (F-76).
 *
 * The private key is written outside git (`.secrets/`), never printed. Use the
 * public key with `nova update --public-key` / `NOVA_UPDATE_PUBLIC_KEY`.
 *
 * Usage: node scripts/dev-update-key.mjs [--out <dir>] [--force]
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
let outDir = path.join(here, "..", ".secrets");
let force = false;
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--out") outDir = path.resolve(args[++i]);
  else if (args[i] === "--force") force = true;
}
fs.mkdirSync(outDir, { recursive: true });

const privateFile = path.join(outDir, "update-key.pem");
const publicFile = path.join(outDir, "update-key.pub.pem");
if (fs.existsSync(privateFile) && !force) {
  process.stderr.write(`Refusing to overwrite ${privateFile} (pass --force)\n`);
  process.exit(1);
}

const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
fs.writeFileSync(privateFile, privateKey.export({ type: "pkcs8", format: "pem" }).toString(), { mode: 0o600 });
fs.writeFileSync(publicFile, publicKey.export({ type: "spki", format: "pem" }).toString(), "utf-8");

process.stdout.write(
  JSON.stringify(
    {
      type: "update-key",
      privateKey: privateFile,
      publicKey: publicFile,
      hint: "NOVA_UPDATE_SIGNING_KEY=<private PEM or its base64>; NOVA_UPDATE_PUBLIC_KEY=<public PEM or its path>",
    },
    null,
    2
  ) + "\n"
);
