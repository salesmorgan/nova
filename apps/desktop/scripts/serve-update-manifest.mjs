#!/usr/bin/env node
/**
 * Serves `latest.json` and the built installers over HTTP (F-76).
 *
 * This is the "host" side of the update channel for local runs and staging:
 * it builds a manifest from the artifacts in the bundle directory, signs it
 * with the release key, and serves the manifest and the files on one origin.
 *
 * Usage:
 *   node scripts/serve-update-manifest.mjs \
 *     --dir target/release/bundle \
 *     --port 8099 \
 *     --key .secrets/update-key.pem \
 *     [--base-url http://127.0.0.1:8099] [--version 0.1.0] [--notes "..."]
 *
 * The installer files may live in `msi/` and `nsis/` under --dir.
 */

import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { buildUpdateManifest, platformKey } from "./lib/signing.mjs";

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(here, "..");
const repoRoot = path.resolve(desktopRoot, "..", "..");

function args(argv) {
  const options = {
    dir: path.join(desktopRoot, "target", "release", "bundle"),
    port: 8099,
    baseUrl: "",
    key: "",
    version: "",
    notes: "",
  };
  for (let i = 0; i < argv.length; i++) {
    const value = argv[i + 1];
    if (argv[i] === "--dir") options.dir = path.resolve(argv[++i]);
    else if (argv[i] === "--port") options.port = Number(argv[++i]);
    else if (argv[i] === "--base-url") options.baseUrl = argv[++i];
    else if (argv[i] === "--key") options.key = path.resolve(argv[++i]);
    else if (argv[i] === "--version") options.version = argv[++i];
    else if (argv[i] === "--notes") options.notes = argv[++i];
    else throw new Error(`unknown option '${argv[i]}'`);
    if (value === undefined) throw new Error(`'${argv[i - 1]}' needs a value`);
  }
  return options;
}

function installerFiles(dir) {
  const files = [];
  for (const sub of ["msi", "nsis"]) {
    const full = path.join(dir, sub);
    if (!fs.existsSync(full)) continue;
    for (const name of fs.readdirSync(full)) {
      if (/\.(msi|exe)$/i.test(name)) files.push(path.join(full, name));
    }
  }
  return files;
}

function main() {
  const options = args(process.argv.slice(2));
  if (!options.key) throw new Error("--key <private PEM> is required");
  const baseUrl = options.baseUrl || `http://127.0.0.1:${options.port}`;
  const files = installerFiles(options.dir);
  if (files.length === 0) throw new Error(`no installers under ${options.dir}`);

  const version =
    options.version || JSON.parse(fs.readFileSync(path.join(desktopRoot, "package.json"), "utf-8")).version;
  const unsigned = buildUpdateManifest({
    version,
    notes: options.notes,
    artifacts: files.map((file) => ({ file, platform: platformKey() })),
    baseUrl,
  });
  const update = require(path.join(repoRoot, "packages", "cli", "dist", "update.js"));
  const signed = update.signUpdateManifest(unsigned, fs.readFileSync(options.key, "utf-8"));

  const byName = new Map(files.map((file) => [path.basename(file), file]));
  const server = http.createServer((req, res) => {
    const urlPath = decodeURIComponent((req.url ?? "/").split("?")[0]);
    if (urlPath === "/latest.json") {
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
      res.end(`${JSON.stringify(signed, null, 2)}\n`);
      return;
    }
    const name = path.basename(urlPath);
    const file = byName.get(name);
    if (!file) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("not found\n");
      return;
    }
    res.writeHead(200, {
      "Content-Type": "application/octet-stream",
      "Content-Length": fs.statSync(file).size,
      "Content-Disposition": `attachment; filename="${name}"`,
    });
    fs.createReadStream(file).pipe(res);
  });

  server.listen(options.port, "127.0.0.1", () => {
    process.stdout.write(
      JSON.stringify(
        {
          type: "update-host",
          manifest: `${baseUrl}/latest.json`,
          artifacts: files.map((file) => `${baseUrl}/${encodeURIComponent(path.basename(file))}`),
          version,
        },
        null,
        2
      ) + "\n"
    );
  });
}

try {
  main();
} catch (err) {
  process.stderr.write(`serve-update-manifest failed: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
}
