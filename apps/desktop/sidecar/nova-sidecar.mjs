#!/usr/bin/env node
/**
 * The Nova desktop sidecar (GAP-PKG-01), development entry.
 *
 * The packaged build uses `runtime/app/nova-sidecar.cjs`, which bundles this
 * body with the workspace packages. This entry keeps the repository layout
 * working: the packages resolve from the built `dist/` directories.
 *
 * Usage: node nova-sidecar.mjs [projectDir] [--port <n>] [--apply-update]
 */

import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import * as fs from "node:fs";
import * as path from "node:path";
import { runSidecar } from "./sidecar-core.mjs";

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));

// The sidecar runs from the repository: the workspace packages are resolved
// from the root, not from this script's directory. A packaged runtime has the
// bundle next to this file instead.
const workspaceRoot = path.resolve(here, "..", "..", "..");
const bundled = path.join(here, "web-engine.cjs");
const webEngine = bundled && fs.existsSync(bundled)
  ? require(bundled)
  : require(path.join(workspaceRoot, "packages", "web-engine", "dist", "index.js"));

const updatePath = path.join(workspaceRoot, "packages", "cli", "dist", "update.js");
const updater = fs.existsSync(updatePath) ? require(updatePath) : undefined;

runSidecar(webEngine.DevServer, {
  updateCheck: updater?.checkForUpdate,
  updateApply: updater?.updateCommandResult,
}).catch((err) => {
  process.stdout.write(`${JSON.stringify({ type: "error", message: err instanceof Error ? err.message : String(err) })}\n`);
  process.exit(1);
});
