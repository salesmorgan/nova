/**
 * Locates the image processing worker script.
 *
 * The worker is a **real file** (`packages/media/worker-code/image-worker.js`),
 * not an `eval`-ed string: an eval-ed worker resolves `require("sharp")` from
 * `process.cwd()`, so the native codecs were not found unless the process
 * happened to run inside the package. A file-based worker resolves its
 * requires relative to itself, which is correct from any working directory.
 */

import * as fs from "node:fs";
import * as path from "node:path";

const WORKER_FILE = "image-worker.js";

/** Absolute path of the worker script, or `undefined` when it is not shipped. */
export function getImageWorkerScriptPath(): string | undefined {
  const candidates = [
    // Compiled layout: <pkg>/dist/image.worker.code.js -> <pkg>/worker-code/…
    path.join(__dirname, "..", "worker-code", WORKER_FILE),
    // Source layout: <pkg>/src/image.worker.code.ts -> <pkg>/worker-code/…
    path.join(__dirname, "..", "worker-code", WORKER_FILE),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return undefined;
}

/** The worker source (for tests and for embedding the code in a custom worker). */
export function getImageWorkerCode(): string {
  const script = getImageWorkerScriptPath();
  if (!script) {
    throw new Error(`image worker script not found (expected worker-code/${WORKER_FILE})`);
  }
  return fs.readFileSync(script, "utf-8");
}
