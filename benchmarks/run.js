/**
 * Nova Repeatable Performance and Memory Benchmark Harness
 * Measures memory footprint (RSS, Heap, External) and execution latencies
 * using Node's native process.memoryUsage() and perf_hooks.
 */

import { spawnSync } from "node:child_process";

if (!global.gc) {
  const result = spawnSync(process.execPath, ["--expose-gc", ...process.execArgv, ...process.argv.slice(1)], {
    stdio: "inherit",
    env: process.env,
  });
  process.exit(result.status ?? 0);
}

import { performance } from "node:perf_hooks";
import {
  BoundedLRUCache,
  BoundedTaskQueue,
  CancellationTokenSource,
  PERFORMANCE_LIMITS,
  isDevServerRssUnderBudget,
  isHarnessRssUnderCeiling,
} from "../packages/core/dist/index.js";
import { DiagnosticCodes } from "../packages/diagnostics/dist/index.js";
import { Tokenizer, Parser } from "../packages/language/dist/index.js";
import { ProjectDocument } from "../packages/project-model/dist/index.js";
import { WebCompiler, ProjectPipeline } from "../packages/web-engine/dist/index.js";
import fs from "node:fs";
import path from "node:path";
import fixtures from "./fixtures.json" with { type: "json" };

function formatBytes(bytes) {
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

// --- Memory budgets (see docs/PERFORMANCE_BUDGET.md §2.1) -------------------
// Two limits, measured against TWO DIFFERENT PROCESSES:
//  1. DEV_SERVER_RSS_BUDGET_MB : the DevServer runs in its OWN child process
//     (benchmarks/dev_server_probe.js), which holds only the editor/compiler —
//     not this driver's fixtures/ASTs/metrics. Its RSS is sampled after
//     mutation churn and a forced GC, so this is an ACCURATE measure of the
//     headless footprint. It is the product's low-memory-first budget and the
//     CI gate.
//  2. HARNESS_RSS_CEILING_MB   : THIS driver process at end-of-run, without a
//     final GC. A looser smoke ceiling to catch pathological leaks; a sanity
//     cap, not a product budget.
// Do not quote either number as "the app's RAM" — see the docs for scopes.
// Values come from @nova/core PERFORMANCE_LIMITS (single source of truth),
// shared with the DevServer status endpoint, the Studio meter and the docs.
const DEV_SERVER_RSS_BUDGET_MB = PERFORMANCE_LIMITS.devServerRssBudgetMb;
const HARNESS_RSS_CEILING_MB = PERFORMANCE_LIMITS.harnessRssCeilingMb;

function getMemorySnapshot() {
  const mem = process.memoryUsage();
  return {
    rss: mem.rss,
    heapUsed: mem.heapUsed,
    heapTotal: mem.heapTotal,
    external: mem.external,
  };
}

import os from "node:os";

console.log("==================================================================");
console.log(" Nova Repeatable Performance Benchmark Harness");
console.log(" Platform Specs:");
console.log(` - OS:         ${os.type()} ${os.release()} (${os.arch()})`);
console.log(` - CPU:        ${os.cpus()[0]?.model || "Unknown"} (${os.cpus().length} cores)`);
console.log(` - Total RAM:  ${formatBytes(os.totalmem())}`);
console.log(` - Free RAM:   ${formatBytes(os.freemem())}`);
console.log(` - Node.js:    ${process.version}`);
console.log("==================================================================");

const baselineMem = getMemorySnapshot();
console.log(`\n[Process Baseline Memory]`);
console.log(`- RSS:        ${formatBytes(baselineMem.rss)}`);
console.log(`- Heap Used:  ${formatBytes(baselineMem.heapUsed)}`);
console.log(`- Heap Total: ${formatBytes(baselineMem.heapTotal)}`);

// Benchmark 1: Bounded LRU Cache under heavy churn
console.log(`\n--- Test 1: BoundedLRUCache Churn (10,000 entries into size 250 capacity) ---`);
const cacheCapacity = 250;
const cache = new BoundedLRUCache(cacheCapacity);

const cacheStart = performance.now();
for (let i = 0; i < 10000; i++) {
  cache.set(`doc-key-${i}`, {
    documentId: `doc-${i}`,
    revision: i,
    tokens: ["component", "Header", "{", "render", "}"],
    diagnostics: [DiagnosticCodes.LANG_UNKNOWN_NAME],
  });
}
const cacheDuration = performance.now() - cacheStart;
const postCacheMem = getMemorySnapshot();

console.log(`- Time Elapsed:   ${cacheDuration.toFixed(2)} ms (avg ${(cacheDuration / 10000).toFixed(4)} ms/op)`);
console.log(`- Cache Size:     ${cache.size} / ${cacheCapacity} (strictly bounded)`);
console.log(`- Heap Delta:     ${formatBytes(postCacheMem.heapUsed - baselineMem.heapUsed)}`);

// Benchmark 2: Bounded Task Queue with Cancellation under rapid typing
console.log(`\n--- Test 2: BoundedTaskQueue Cancellation Simulation (Rapid Keystrokes) ---`);
const queue = new BoundedTaskQueue({ maxConcurrency: 1 });
let executedTasks = 0;
let cancelledTasks = 0;

const queueStart = performance.now();
const ctsArray = [];

for (let i = 0; i < 20; i++) {
  const cts = new CancellationTokenSource();
  ctsArray.push(cts);

  // If new typing arrives, cancel previous token immediately
  if (i > 0) {
    ctsArray[i - 1].cancel();
  }

  queue.enqueue(async (token) => {
    token.throwIfCancelled();
    await new Promise((resolve) => setTimeout(resolve, 5));
    token.throwIfCancelled();
    executedTasks++;
  }, cts).catch((err) => {
    if (err.name === "CancellationError") {
      cancelledTasks++;
    }
  });
}

// Allow asynchronous queue events to settle
await new Promise((resolve) => setTimeout(resolve, 150));
const queueDuration = performance.now() - queueStart;

console.log(`- Total Tasks Queued: 20`);
console.log(`- Cancelled on Keystroke: ${cancelledTasks}`);
console.log(`- Completed:             ${executedTasks}`);
console.log(`- Elapsed Time:          ${queueDuration.toFixed(2)} ms`);

// Benchmark 3: Document Diagnostics Payload Scaling (Small vs Medium vs Large)
console.log(`\n--- Test 3: Synthetic Diagnostic Generation & Map Lookups ---`);

const testSizes = [
  { name: "Small Document", iterations: 15 },
  { name: "Medium Document", iterations: 150 },
  { name: "Large Document", iterations: 1500 },
];

for (const test of testSizes) {
  const start = performance.now();
  const memBefore = process.memoryUsage().heapUsed;
  
  const diagnosticsList = [];
  for (let i = 0; i < test.iterations; i++) {
    diagnosticsList.push({
      id: `diag-${i}`,
      code: DiagnosticCodes.LANG_INVALID_PROPERTY_VALUE,
      severity: "error",
      impact: "blocking",
      recovery: "continue",
      title: "Invalid property value",
      message: `Property value on node ${i} is not recognized`,
      fingerprint: `fp-prop-val-${i}`,
      projectRevision: 1,
      documentVersion: 1,
      primary: {
        uri: "file:///project/src/index.nova",
        start: i * 20,
        end: i * 20 + 10,
      },
    });
  }

  const duration = performance.now() - start;
  const memAfter = process.memoryUsage().heapUsed;

  console.log(`[${test.name} - ${test.iterations} items]`);
  console.log(`  Latency:     ${duration.toFixed(3)} ms`);
  console.log(`  Heap Delta:  ${formatBytes(Math.max(0, memAfter - memBefore))}`);
}

// Benchmark 4: Statistical Sampling (Median, p95) of Parser at Multiple Source Sizes
console.log(`\n--- Test 4: Parser Latency Statistical Distribution (50 samples each) ---`);

function benchmarkSnippet(snippet, samples = 50) {
  // Warmup pass
  for (let w = 0; w < 5; w++) {
    const t = new Tokenizer(snippet).tokenize();
    new Parser(t).parse();
  }

  const timings = [];
  for (let s = 0; s < samples; s++) {
    const t0 = performance.now();
    const tokens = new Tokenizer(snippet).tokenize();
    new Parser(tokens).parse();
    timings.push(performance.now() - t0);
  }

  timings.sort((a, b) => a - b);
  const p50 = timings[Math.floor(timings.length * 0.5)];
  const p95 = timings[Math.floor(timings.length * 0.95)];
  return { p50, p95, min: timings[0], max: timings[timings.length - 1] };
}

function generateNestedSource(layerCount) {
  let inner = `text(content: "Leaf node")`;
  for (let i = 0; i < layerCount; i++) {
    inner = `view(class: "layer-${i}") { ${inner} button(label: "btn-${i}") }`;
  }
  return `component App { render { ${inner} } }`;
}

// 7 layers gives 15 nodes, 74 layers gives 149 nodes, 749 layers gives 1499 nodes
let smallSnippet = generateNestedSource(7);
let medSnippet = generateNestedSource(74);
let largeSnippet = generateNestedSource(749);

let smallAst = new Parser(new Tokenizer(smallSnippet).tokenize()).parse();
let medAst = new Parser(new Tokenizer(medSnippet).tokenize()).parse();
let largeAst = new Parser(new Tokenizer(largeSnippet).tokenize()).parse();

function countNodes(node) {
  if (!node) return 0;
  let count = 1;
  for (const c of node.children) {
    if (typeof c !== "string") count += countNodes(c);
  }
  return count;
}

const smallCount = countNodes(smallAst.root);
const medCount = countNodes(medAst.root);
const largeCount = countNodes(largeAst.root);

const smallStats = benchmarkSnippet(smallSnippet);
const medStats = benchmarkSnippet(medSnippet);
const largeStats = benchmarkSnippet(largeSnippet);

console.log(`[Small Source: ${smallSnippet.length} chars, ${smallCount} AST nodes]`);
console.log(`  Parser:   Median (p50): ${smallStats.p50.toFixed(4)} ms | p95: ${smallStats.p95.toFixed(4)} ms`);
console.log(`[Medium Source: ${medSnippet.length} chars, ${medCount} AST nodes]`);
console.log(`  Parser:   Median (p50): ${medStats.p50.toFixed(4)} ms | p95: ${medStats.p95.toFixed(4)} ms`);
console.log(`[Large Source: ${largeSnippet.length} chars, ${largeCount} AST nodes]`);
console.log(`  Parser:   Median (p50): ${largeStats.p50.toFixed(4)} ms | p95: ${largeStats.p95.toFixed(4)} ms`);

// Benchmark 5: Project Model Indexing and WebCompiler Rendering
console.log(`\n--- Test 5: Project Model Indexing and WebCompiler Latency (50 runs each) ---`);
const compiler = new WebCompiler();

function benchmarkPipeline(astRoot, samples = 50) {
  const modelTimings = [];
  const renderTimings = [];

  for (let i = 0; i < samples; i++) {
    const t0 = performance.now();
    const doc = new ProjectDocument({ uri: "bench.nova", version: 1, root: astRoot });
    modelTimings.push(performance.now() - t0);

    const t1 = performance.now();
    compiler.compileToHtml(astRoot);
    renderTimings.push(performance.now() - t1);
  }

  modelTimings.sort((a, b) => a - b);
  renderTimings.sort((a, b) => a - b);

  return {
    modelP50: modelTimings[Math.floor(modelTimings.length * 0.5)],
    modelP95: modelTimings[Math.floor(modelTimings.length * 0.95)],
    renderP50: renderTimings[Math.floor(renderTimings.length * 0.5)],
    renderP95: renderTimings[Math.floor(renderTimings.length * 0.95)],
  };
}

const pSmall = benchmarkPipeline(smallAst.root);
const pMed = benchmarkPipeline(medAst.root);
const pLarge = benchmarkPipeline(largeAst.root);

console.log(`[Small Tree: ${smallCount} nodes]`);
console.log(`  Model Init:   Median ${pSmall.modelP50.toFixed(4)} ms | p95: ${pSmall.modelP95.toFixed(4)} ms`);
console.log(`  HTML Render:  Median ${pSmall.renderP50.toFixed(4)} ms | p95: ${pSmall.renderP95.toFixed(4)} ms`);
console.log(`[Medium Tree: ${medCount} nodes]`);
console.log(`  Model Init:   Median ${pMed.modelP50.toFixed(4)} ms | p95: ${pMed.modelP95.toFixed(4)} ms`);
console.log(`  HTML Render:  Median ${pMed.renderP50.toFixed(4)} ms | p95: ${pMed.renderP95.toFixed(4)} ms`);
console.log(`[Large Tree: ${largeCount} nodes]`);
console.log(`  Model Init:   Median ${pLarge.modelP50.toFixed(4)} ms | p95: ${pLarge.modelP95.toFixed(4)} ms`);
console.log(`  HTML Render:  Median ${pLarge.renderP50.toFixed(4)} ms | p95: ${pLarge.renderP95.toFixed(4)} ms`);

smallSnippet = null;
medSnippet = null;
largeSnippet = null;
smallAst = null;
medAst = null;
largeAst = null;
ProjectPipeline.clearCache();
if (typeof global.gc === "function") {
  try {
    global.gc();
    await new Promise((r) => setTimeout(r, 50));
    global.gc();
  } catch {}
}

console.log(
  `\n--- Test 6: DevServer (isolated child process) mutation churn — core budget ${DEV_SERVER_RSS_BUDGET_MB} MB RSS ---`
);

// Run the DevServer in its OWN process so the core-budget reading contains only
// the editor/compiler, not this driver's fixtures, ASTs and metrics.
const probePath = path.join(process.cwd(), "benchmarks", "dev_server_probe.js");
const probeRun = spawnSync(process.execPath, ["--expose-gc", probePath], {
  encoding: "utf-8",
  env: process.env,
  maxBuffer: 16 * 1024 * 1024,
});

let coreRssMB = null;
let coreOperationsMs = null;
let underBudget = false;

const marker = (probeRun.stdout || "")
  .split(/\r?\n/)
  .find((line) => line.startsWith("NOVA_PROBE_RESULT "));

if (!marker) {
  console.log(`- Probe failed (exit ${probeRun.status ?? "?"}): could not read isolated DevServer measurement.`);
  const errText = (probeRun.stderr || "").trim();
  if (errText) console.log(`  stderr: ${errText.split(/\r?\n/).slice(-3).join(" | ")}`);
} else {
  const data = JSON.parse(marker.slice("NOVA_PROBE_RESULT ".length));
  if (!data.ok) {
    console.log(`- Probe reported failure: ${data.error || "unknown error"}`);
  } else {
    coreRssMB = data.rssMB;
    coreOperationsMs = data.operationsMs;
    underBudget = isDevServerRssUnderBudget(data.rss);
    console.log(
      `- ${data.operations} Studio API Operations: ${data.operationsMs.toFixed(2)} ms (avg ${(data.operationsMs / data.operations).toFixed(3)} ms/op)`
    );
    console.log(`- DevServer process RSS (isolated): ${coreRssMB} MB`);
    if (typeof data.pipelineWorkerRssMB === "number" && data.pipelineWorkerRssMB > 0) {
      console.log(
        `- Pipeline worker (separate process, mode=${data.pipelineMode ?? "n/a"}): ${data.pipelineWorkerRssMB} MB  [reported separately, not in the core figure]`
      );
    }
    console.log(
      `- Core budget (< ${DEV_SERVER_RSS_BUDGET_MB} MB):        ${
        underBudget
          ? `PASS (${coreRssMB} MB < ${DEV_SERVER_RSS_BUDGET_MB} MB)`
          : `FAIL (${coreRssMB} MB >= ${DEV_SERVER_RSS_BUDGET_MB} MB)`
      }  [product budget, CI gate]`
    );
  }
}

console.log(`\n==================================================================`);
console.log(` Memory Summary (two distinct processes — do not conflate):`);
console.log(`   1. Core runtime — DevServer in its OWN process via dev_server_probe.js (post-GC).`);
console.log(
  `      budget < ${DEV_SERVER_RSS_BUDGET_MB} MB; measured ${coreRssMB === null ? "n/a" : coreRssMB + " MB"}  =>  ${underBudget ? "PASS" : "FAIL"}`
);
console.log(`      Accurate headless footprint. CI gate.`);
console.log(`   2. Harness driver — THIS process only (fixtures/ASTs/metrics), no final GC.`);
console.log(`      ceiling < ${HARNESS_RSS_CEILING_MB} MB (smoke cap, not a product budget).`);
console.log(`   Neither equals the desktop app's total RAM; see docs/PERFORMANCE_BUDGET.md §2.1.`);

const finalMem = getMemorySnapshot();
const passesMemoryTarget = isHarnessRssUnderCeiling(finalMem.rss);

console.log(`\n Measured Harness Process Status:`);
console.log(` - RSS:       ${formatBytes(finalMem.rss)}`);
console.log(` - Heap:      ${formatBytes(finalMem.heapUsed)}`);
console.log(` - External:  ${formatBytes(finalMem.external || 0)}`);
console.log(` - Harness smoke ceiling (< ${HARNESS_RSS_CEILING_MB} MB): ${passesMemoryTarget ? "PASS" : "FAIL"}`);
console.log(`==================================================================\n`);

// Signal failure to CI/scripts: a benchmark that misses its budget must not exit 0.
if (!underBudget || !passesMemoryTarget) {
  process.exitCode = 1;
}
