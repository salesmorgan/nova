/**
 * Asset index worker (GAP-RT-01 Phase C).
 *
 * Scanning the asset directory hashes every file, which is slow for a project
 * with many assets (measured: ~370 ms for 300 assets). Running it here keeps
 * that work off the DevServer's event loop.
 *
 * Protocol: receives `{ __novaType: "job", __novaJobId, request }` and replies
 * `{ __novaType: "result", __novaJobId, ok: true, result }` with a
 * serializable projection of the asset index.
 */

import { parentPort } from "node:worker_threads";
import { scanAssets } from "@nova/assets";
import type { AssetIndex, AssetRecord } from "@nova/assets";

export interface AssetIndexProjection {
  root: string;
  assetsDir: string;
  assets: AssetRecord[];
  scannedSources: number;
  generatedAt: number;
}

function project(index: AssetIndex): AssetIndexProjection {
  return {
    root: index.root,
    assetsDir: index.assetsDir,
    assets: index.assets,
    scannedSources: index.scannedSources,
    generatedAt: index.generatedAt,
  };
}

const port = parentPort;
if (port) {
  port.on("message", (message: unknown) => {
    if (!message || typeof message !== "object") return;
    const msg = message as { __novaType?: string; __novaJobId?: number; request?: { projectDir?: string } };
    if (msg.__novaType !== "job") return;
    try {
      const projectDir = msg.request?.projectDir;
      if (typeof projectDir !== "string" || projectDir === "") {
        throw new Error("Asset index request requires a projectDir.");
      }
      const index = scanAssets(projectDir);
      port.postMessage({
        __novaType: "result",
        __novaJobId: msg.__novaJobId,
        ok: true,
        result: project(index),
      });
    } catch (error) {
      port.postMessage({
        __novaType: "result",
        __novaJobId: msg.__novaJobId,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });
}
