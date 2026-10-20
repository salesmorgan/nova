/**
 * Isolated DevServer memory probe.
 *
 * Run as a CHILD process by benchmarks/run.js so that the "core runtime" RSS
 * budget is measured against a process that contains ONLY the editor/compiler
 * server — not the benchmark driver's fixtures, ASTs and metrics. This makes
 * the core-budget gate an accurate measure of the headless DevServer footprint.
 *
 * Protocol: writes exactly one line `NOVA_PROBE_RESULT <json>` to stdout.
 * Exit code 0 on success, 1 on failure (driver treats failure as a gate FAIL).
 */

import { DevServer } from "../packages/web-engine/dist/index.js";
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";

const PORT = Number(process.env.NOVA_PROBE_PORT || 4831);
const OPERATIONS = 50;
const tmpDir = path.join(process.cwd(), `tmp-devserver-probe-${Date.now()}`);

function emit(result) {
  console.log("NOVA_PROBE_RESULT " + JSON.stringify(result));
}

fs.mkdirSync(path.join(tmpDir, "src"), { recursive: true });
fs.writeFileSync(
  path.join(tmpDir, "nova.project.json"),
  JSON.stringify({ name: "ProbeApp", version: "1.0.0", schemaVersion: 1, entry: "src/App.nv" }),
  "utf-8"
);
fs.writeFileSync(
  path.join(tmpDir, "src", "App.nv"),
  `component App { render { view { text(content: "Probe") } } }`,
  "utf-8"
);

const server = new DevServer();
const base = `http://127.0.0.1:${PORT}`;
let result;
try {
  await server.start(tmpDir, PORT);

  const proj = await (await fetch(`${base}/__nova_api/project`)).json();
  const rootId = proj.document.id;

  // Render the preview once so the pipeline worker (separate process) is
  // actually exercised and its RSS can be reported honestly.
  await fetch(`${base}/`);

  const start = performance.now();
  for (let i = 0; i < OPERATIONS; i++) {
    await fetch(`${base}/__nova_api/operation`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "set_style", targetId: rootId, property: "padding", value: `${i}px` }),
    });
  }
  const operationsMs = performance.now() - start;

  // Settle and force GC so the sample reflects steady-state, not churn garbage.
  if (typeof global.gc === "function") {
    try {
      global.gc();
      await new Promise((r) => setTimeout(r, 10));
      global.gc();
    } catch {}
  }

  const status = await (await fetch(`${base}/__nova_api/status`)).json();
  const jobs = await (await fetch(`${base}/__nova_api/jobs`)).json();
  const mem = process.memoryUsage();
  result = {
    ok: true,
    rss: mem.rss,
    rssMB: Number((mem.rss / (1024 * 1024)).toFixed(2)),
    serverReportedMB: status?.memory?.rssMB ?? null,
    // The pipeline worker is a separate process (GAP-RT-01 Phase C): its RSS
    // is reported separately so the core budget is never understated.
    pipelineWorkerRssMB:
      typeof jobs?.pipeline?.childRssBytes === "number"
        ? Number((jobs.pipeline.childRssBytes / (1024 * 1024)).toFixed(2))
        : null,
    pipelineMode: jobs?.pipeline?.mode ?? null,
    operations: OPERATIONS,
    operationsMs: Number(operationsMs.toFixed(2)),
  };
} catch (error) {
  result = { ok: false, rss: 0, rssMB: null, error: error instanceof Error ? error.message : String(error) };
} finally {
  try {
    await server.stop();
  } catch {}
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

emit(result);
process.exit(result.ok ? 0 : 1);
