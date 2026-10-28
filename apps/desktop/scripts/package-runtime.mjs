#!/usr/bin/env node
/**
 * GAP-PKG-01 Phase 2: assemble the self-contained sidecar runtime.
 *
 * `apps/desktop/runtime/` is what the installer ships:
 *
 *   runtime/node/node(.exe)        the bundled Node (no system Node needed)
 *   runtime/app/nova-sidecar.cjs   the sidecar + the workspace, bundled
 *   runtime/app/node_modules/      the native packages kept external (esbuild)
 *   runtime/worker-code/           the media worker (a real file, not bundled)
 *   runtime/runtime.json           versions + hashes for verification
 *
 * The Tauri shell resolves this directory from its resource dir at runtime;
 * in the repository it falls back to the source layout.
 *
 * Usage: node scripts/package-runtime.mjs [--out <dir>] [--no-node]
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..", "..", "..");
const desktopRoot = path.resolve(here, "..");

function args(argv) {
  const options = { outDir: path.join(desktopRoot, "runtime"), withNode: true };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--out") options.outDir = path.resolve(argv[++i]);
    else if (argv[i] === "--no-node") options.withNode = false;
  }
  return options;
}

function sha256(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function copyFile(from, to) {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  try {
    fs.linkSync(from, to);
  } catch {
    fs.copyFileSync(from, to);
  }
}

function copyDir(from, to, filter = () => true) {
  fs.cpSync(from, to, {
    recursive: true,
    // pnpm's node_modules entries are symlinks into .pnpm: recreate the
    // content, not the link (symlink creation needs developer mode).
    dereference: true,
    filter: (source) => filter(source.replace(/\\/g, "/")),
  });
}

/** The esbuild package and its platform binary, resolved from the workspace. */
function esbuildPackages() {
  const fromWebEngine = { paths: [path.join(repoRoot, "packages", "web-engine")] };
  const pkg = path.dirname(require.resolve("esbuild/package.json", fromWebEngine));
  const platformName = `@esbuild/${process.platform === "win32" ? "win32" : process.platform}-${process.arch}`;
  let platformPkg;
  try {
    platformPkg = path.dirname(require.resolve(`${platformName}/package.json`, fromWebEngine));
  } catch {
    platformPkg = undefined;
  }
  return { pkg, platformName, platformPkg };
}

async function bundleSidecar(outFile) {
  const esbuild = require(require.resolve("esbuild", { paths: [path.join(repoRoot, "packages", "web-engine")] }));
  // The workspace packages are symlinked per package, not from apps/desktop,
  // so point the bundler at the built entry points explicitly.
  const alias = { "@nova/cli/update": path.join(repoRoot, "packages", "cli", "dist", "update.js") };
  for (const name of fs.readdirSync(path.join(repoRoot, "packages"))) {
    const pkgFile = path.join(repoRoot, "packages", name, "package.json");
    if (!fs.existsSync(pkgFile)) continue;
    const pkg = JSON.parse(fs.readFileSync(pkgFile, "utf-8"));
    if (typeof pkg.name === "string" && pkg.name.startsWith("@nova/") && pkg.name !== "@nova/cli") {
      alias[pkg.name] = path.join(repoRoot, "packages", name, "dist", "index.js");
    }
  }
  const entry = `
import { DevServer } from "@nova/web-engine";
import { checkForUpdate, updateCommandResult } from "@nova/cli/update";
import { runSidecar } from "./sidecar-core.mjs";
runSidecar(DevServer, { updateCheck: checkForUpdate, updateApply: updateCommandResult });
`;
  await esbuild.build({
    stdin: { contents: entry, resolveDir: path.join(desktopRoot, "sidecar"), sourcefile: "sidecar-entry.mjs", loader: "js" },
    outfile: outFile,
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node20",
    alias,
    // esbuild is a native binary: keep it external and copy the packages.
    external: ["esbuild", "sharp"],
    logLevel: "silent",
    legalComments: "none",
  });
}

async function main() {
  const options = args(process.argv.slice(2));
  const outDir = options.outDir;
  fs.rmSync(outDir, { recursive: true, force: true });
  const appDir = path.join(outDir, "app");
  fs.mkdirSync(appDir, { recursive: true });

  // 1. The sidecar bundle.
  const bundleFile = path.join(appDir, "nova-sidecar.cjs");
  await bundleSidecar(bundleFile);

  // 2. The packages kept external.
  const nodeModules = path.join(appDir, "node_modules");
  const esbuild = esbuildPackages();
  copyDir(esbuild.pkg, path.join(nodeModules, "esbuild"), (p) => !p.includes("/node_modules/.cache"));
  if (esbuild.platformPkg) {
    copyDir(esbuild.platformPkg, path.join(nodeModules, esbuild.platformName));
  }
  let sharpCopied = false;
  try {
    // sharp lives under @nova/media in the pnpm store, not at the repo root,
    // and its "exports" map blocks require("./package.json") — copy by path.
    const mediaModules = path.join(repoRoot, "packages", "media", "node_modules");
    const sharpPkg = path.join(mediaModules, "sharp");
    if (!fs.existsSync(path.join(sharpPkg, "package.json"))) throw new Error("sharp not installed");
    copyDir(sharpPkg, path.join(nodeModules, "sharp"));
    // Every sharp dependency (semver, detect-libc, @img/* prebuilds) sits as
    // a sibling of the real (pnpm store) sharp directory.
    const realSharp = fs.realpathSync(sharpPkg);
    for (const peer of fs.readdirSync(path.dirname(realSharp))) {
      const peerPath = path.join(path.dirname(realSharp), peer);
      if (peer === "sharp" || !fs.statSync(peerPath).isDirectory()) continue;
      copyDir(peerPath, path.join(nodeModules, peer));
    }
    sharpCopied = true;
  } catch {
    // Optional: without sharp the image ladder is skipped with a warning.
  }

  // 3. The media worker is a real file (its requires resolve next to it).
  const workerSrc = path.join(repoRoot, "packages", "media", "worker-code");
  if (fs.existsSync(workerSrc)) {
    copyDir(workerSrc, path.join(outDir, "worker-code"));
  }

  // 4. The bundled Node - pinned, not system.
  let nodeInfo = null;
  if (options.withNode) {
    // The engine floor: the installer vendors a Node that the bundle was
    // built against; an older engine is refused (NOVA_NODE_MIN_MAJOR).
    const minMajor = Number(process.env.NOVA_NODE_MIN_MAJOR ?? 20);
    const major = Number(process.version.slice(1).split(".")[0]);
    if (Number.isInteger(minMajor) && major < minMajor) {
      process.stderr.write(
        `package-runtime: the chosen engine is Node ${process.version} but the pin requires >= ${minMajor} (NOVA_NODE_MIN_MAJOR)\n`
      );
      process.exit(1);
    }
    const source = process.env.NOVA_NODE_BINARY || process.execPath;
    const name = process.platform === "win32" ? "node.exe" : "node";
    const target = path.join(outDir, "node", name);
    copyFile(source, target);
    if (process.platform !== "win32") fs.chmodSync(target, 0o755);
    nodeInfo = { version: process.version, path: `node/${name}`, sha256: sha256(target) };
  }

  const pkg = JSON.parse(fs.readFileSync(path.join(desktopRoot, "package.json"), "utf-8"));
  const runtime = {
    version: pkg.version,
    createdAt: new Date().toISOString(),
    platform: `${process.platform}-${process.arch}`,
    node: nodeInfo,
    sidecar: { path: "app/nova-sidecar.cjs", sha256: sha256(bundleFile), bytes: fs.statSync(bundleFile).size },
    esbuild: { version: JSON.parse(fs.readFileSync(path.join(esbuild.pkg, "package.json"), "utf-8")).version, platform: esbuild.platformName },
    sharp: sharpCopied,
    mediaWorker: fs.existsSync(path.join(outDir, "worker-code", "image-worker.js")),
  };
  fs.writeFileSync(path.join(outDir, "runtime.json"), `${JSON.stringify(runtime, null, 2)}\n`, "utf-8");
  // The Tauri resource glob (`runtime/**/*`) must match even on a fresh
  // checkout, before the first assembly - otherwise `tauri dev` cannot build.
  fs.writeFileSync(path.join(outDir, ".gitkeep"), "", "utf-8");
  process.stdout.write(`${JSON.stringify({ type: "runtime", outDir, node: runtime.node?.version ?? null, sidecarBytes: runtime.sidecar.bytes })}\n`);
}

main().catch((err) => {
  process.stderr.write(`package-runtime failed: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
  process.exit(1);
});
