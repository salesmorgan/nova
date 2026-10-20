#!/usr/bin/env node
/**
 * The Nova desktop sidecar (GAP-PKG-01).
 *
 * The Tauri shell cannot host the Studio itself: the Studio is served by the
 * DevServer, which is Node. So the shell starts this script as a sidecar and
 * reads the port it reports.
 *
 * The contract with the shell:
 * - one line of JSON on stdout when the server is ready:
 *   `{"type":"ready","port":3000,"studio":"http://127.0.0.1:3000/__nova_studio"}`
 * - one line of JSON on stdout when the server stops:
 *   `{"type":"stopped"}`
 * - the process exits when the server stops (the shell watches it).
 *
 * Usage: node nova-sidecar.mjs [projectDir] [--port <n>]
 */

import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import * as path from "node:path";

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));

// The sidecar runs from the repository: the workspace packages are resolved
// from the root, not from this script's directory.
const workspaceRoot = path.resolve(here, "..", "..", "..");
const { DevServer } = require(path.join(workspaceRoot, "packages", "web-engine", "dist", "index.js"));

function parseArgs(argv) {
  const options = { projectDir: process.cwd(), port: 0 };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--port") {
      const value = Number(argv[++i]);
      if (Number.isInteger(value) && value >= 0 && value <= 65535) options.port = value;
    } else if (!arg.startsWith("--")) {
      options.projectDir = path.resolve(arg);
    }
  }
  return options;
}

function emit(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const server = new DevServer();

  let port;
  try {
    port = await server.start(options.projectDir, options.port);
  } catch (err) {
    emit({ type: "error", message: err instanceof Error ? err.message : String(err) });
    process.exit(1);
  }

  emit({
    type: "ready",
    port,
    studio: `http://127.0.0.1:${port}/__nova_studio`,
    preview: `http://127.0.0.1:${port}/`,
  });

  const shutdown = async () => {
    try {
      await server.stop();
    } catch {
      // The shell is going away anyway.
    }
    emit({ type: "stopped" });
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

main().catch((err) => {
  emit({ type: "error", message: err instanceof Error ? err.message : String(err) });
  process.exit(1);
});
