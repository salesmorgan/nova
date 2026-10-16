/**
 * Nova Repeatable Performance and Memory Benchmark Harness
 * Measures memory footprint (RSS, Heap, External) and execution latencies
 * using Node's native process.memoryUsage() and perf_hooks.
 */

import { performance } from "node:perf_hooks";
import { BoundedLRUCache, BoundedTaskQueue, CancellationTokenSource } from "../packages/core/dist/index.js";
import { DiagnosticCodes } from "../packages/diagnostics/dist/index.js";
import { Tokenizer, Parser } from "../packages/language/dist/index.js";
import fixtures from "./fixtures.json" with { type: "json" };

function formatBytes(bytes) {
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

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

const smallSnippet = `component S { render { view { text(content: "hi") } } }`;
const medSnippet = `component M { render { view { text(content: "hello") button(label: "click") } } }`.repeat(20);
const largeSnippet = `component L { render { view { text(content: "enterprise") button(label: "action") } } }`.repeat(200);

const smallStats = benchmarkSnippet(smallSnippet);
const medStats = benchmarkSnippet(medSnippet);
const largeStats = benchmarkSnippet(largeSnippet);

console.log(`[Small Source: ${smallSnippet.length} chars]`);
console.log(`  Median (p50): ${smallStats.p50.toFixed(4)} ms | p95: ${smallStats.p95.toFixed(4)} ms`);
console.log(`[Medium Source: ${medSnippet.length} chars]`);
console.log(`  Median (p50): ${medStats.p50.toFixed(4)} ms | p95: ${medStats.p95.toFixed(4)} ms`);
console.log(`[Large Source: ${largeSnippet.length} chars]`);
console.log(`  Median (p50): ${largeStats.p50.toFixed(4)} ms | p95: ${largeStats.p95.toFixed(4)} ms`);

const finalMem = getMemorySnapshot();
const passesMemoryTarget = finalMem.rss < 250 * 1024 * 1024;

console.log(`\n==================================================================`);
console.log(` Measured Process Status:`);
console.log(` - RSS:       ${formatBytes(finalMem.rss)}`);
console.log(` - Heap:      ${formatBytes(finalMem.heapUsed)}`);
console.log(` - Budget Check (< 250 MB): ${passesMemoryTarget ? "PASS" : "FAIL"}`);
console.log(`==================================================================\n`);
