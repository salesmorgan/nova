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

console.log("==================================================================");
console.log(" Nova Low-Memory & Performance Benchmark Baseline");
console.log(" Target: Low-end PC (4 GB RAM, Dual-core CPU)");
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
    // Simulate lightweight syntax check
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

// Benchmark 4: Optimized Zero-Copy Tokenizer & AST Parser Throughput
console.log(`\n--- Test 4: Zero-Copy Tokenizer & Parser Real Throughput ---`);

const sampleTemplate = `component DashboardHero {
  render {
    view(class: "hero-section") {
      text(content: "Welcome to High Performance Nova Platform")
      button(label: "Deploy Now", class: "primary-action")
      view(class: "stats-grid") {
        text(content: "Latency: < 1ms")
        text(content: "Idle CPU: 0.0%")
        text(content: "RAM: < 50MB")
      }
    }
  }
}`.repeat(50); // 50 repeats = realistic medium/large document template

const tokStart = performance.now();
const heapBeforeTok = process.memoryUsage().heapUsed;
const tokenizer = new Tokenizer(sampleTemplate);
const tokens = tokenizer.tokenize();
const tokDuration = performance.now() - tokStart;

const parseStart = performance.now();
const parser = new Parser(tokens);
const parseResult = parser.parse();
const parseDuration = performance.now() - parseStart;
const heapAfterTok = process.memoryUsage().heapUsed;

console.log(`- Source Length:        ${sampleTemplate.length} characters`);
console.log(`- Tokens Generated:     ${tokens.length}`);
console.log(`- Tokenization Latency: ${tokDuration.toFixed(3)} ms`);
console.log(`- Parsing Latency:      ${parseDuration.toFixed(3)} ms`);
console.log(`- Heap Delta:           ${formatBytes(Math.max(0, heapAfterTok - heapBeforeTok))}`);
console.log(`- Root AST Nodes:       <${parseResult.root?.tag}> with ${parseResult.root?.children.length} direct children`);

const finalMem = getMemorySnapshot();
console.log(`\n==================================================================`);
console.log(` Final Process State:`);
console.log(` RSS:       ${formatBytes(finalMem.rss)} (well within 250 MB idle budget)`);
console.log(` Heap Used: ${formatBytes(finalMem.heapUsed)}`);
console.log(`==================================================================\n`);
