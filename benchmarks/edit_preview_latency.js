/**
 * Nova Edit -> Preview Latency Breakdown
 *
 * Decision-support instrumentation (not a release gate). Decomposes one
 * user-visible "edit then see the preview" round trip into its stages so we can
 * see where latency actually goes before optimizing anything.
 *
 * Stages measured per project size:
 *   - HTTP round trip : POST /__nova_api/operation (the edit) + GET / (the preview)
 *   - Op POST alone   : cost of applying the visual edit on the server
 *   - GET / alone     : cost of fetching the regenerated preview page
 *   - Pipeline CPU    : ProjectPipeline.executeAsync for a new revision (warm parse cache)
 *   - Render alone    : WebCompiler.compileToHtml on the parsed tree
 *   - Parse cold      : tokenize + parse from scratch
 *
 * Derived:
 *   - HTTP overhead      = HTTP round trip - Pipeline CPU   (framing, JSON, disk, SSE)
 *   - Model+validate+IO  = Pipeline CPU    - Render alone
 */

import { performance } from "node:perf_hooks";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { Tokenizer, Parser } from "../packages/language/dist/index.js";
import { WebCompiler, DevServer, ProjectPipeline } from "../packages/web-engine/dist/index.js";

function stats(samples) {
  const s = [...samples].sort((a, b) => a - b);
  const at = (q) => s[Math.min(s.length - 1, Math.floor(s.length * q))];
  return { p50: at(0.5), p95: at(0.95), min: s[0], max: s[s.length - 1] };
}

function ms(n) {
  return `${n.toFixed(3)} ms`;
}

function generateNestedSource(layerCount) {
  let inner = `text(content: "Leaf node")`;
  for (let i = 0; i < layerCount; i++) {
    inner = `view(class: "layer-${i}") { ${inner} button(label: "btn-${i}") }`;
  }
  return `component App { render { ${inner} } }`;
}

function countNodes(node) {
  if (!node) return 0;
  let count = 1;
  for (const c of node.children) {
    if (typeof c !== "string") count += countNodes(c);
  }
  return count;
}

const SIZES = [
  { name: "Small", layers: 7 },
  { name: "Medium", layers: 74 },
  { name: "Large", layers: 749 },
];

const ITERATIONS = 40;
const WARMUP = 5;

async function measureHttpRoundTrip(projectDir) {
  const server = new DevServer();
  const port = await server.start(projectDir, 0);
  const base = `http://127.0.0.1:${port}`;

  const projData = await (await fetch(`${base}/__nova_api/project`)).json();
  const rootId = projData.document.id;

  // Warmup: prime caches + JIT.
  for (let i = 0; i < WARMUP; i++) {
    await fetch(`${base}/__nova_api/operation`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "set_style", targetId: rootId, property: "padding", value: `w${i}px` }),
    });
    await (await fetch(`${base}/`)).text();
  }

  const opSamples = [];
  const getSamples = [];
  const totalSamples = [];

  try {
    for (let i = 0; i < ITERATIONS; i++) {
      const t0 = performance.now();
      await fetch(`${base}/__nova_api/operation`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type: "set_style", targetId: rootId, property: "padding", value: `${i}px` }),
      });
      const t1 = performance.now();
      const html = await (await fetch(`${base}/`)).text();
      const t2 = performance.now();

      if (!html || html.length === 0) throw new Error("empty preview body");

      opSamples.push(t1 - t0);
      getSamples.push(t2 - t1);
      totalSamples.push(t2 - t0);
    }
  } finally {
    await server.stop();
  }

  return { op: stats(opSamples), get: stats(getSamples), total: stats(totalSamples) };
}

async function measurePipelineCpu(projectDir) {
  // Use revisions strictly above anything the DevServer used for this dir so the
  // coalescing queue never rejects them as superseded.
  let rev = 1_000_000;
  for (let i = 0; i < WARMUP; i++) {
    await ProjectPipeline.executeAsync(projectDir, { projectRevision: ++rev });
  }
  const samples = [];
  for (let i = 0; i < ITERATIONS; i++) {
    const t0 = performance.now();
    const result = await ProjectPipeline.executeAsync(projectDir, { projectRevision: ++rev });
    const t1 = performance.now();
    if (!result.success) {
      console.log("  [debug] pipeline diagnostics:", (result.diagnostics || []).map((d) => `${d.code}: ${d.message}`).slice(0, 5));
      throw new Error("pipeline failed");
    }
    samples.push(t1 - t0);
  }
  return stats(samples);
}

function measureRenderAndParse(source) {
  const compiler = new WebCompiler();
  const ast = new Parser(new Tokenizer(source).tokenize()).parse();

  for (let i = 0; i < WARMUP; i++) compiler.compileToHtml(ast.root);
  const renderSamples = [];
  for (let i = 0; i < ITERATIONS; i++) {
    const t0 = performance.now();
    compiler.compileToHtml(ast.root);
    renderSamples.push(performance.now() - t0);
  }

  for (let i = 0; i < WARMUP; i++) new Parser(new Tokenizer(source).tokenize()).parse();
  const parseSamples = [];
  for (let i = 0; i < ITERATIONS; i++) {
    const t0 = performance.now();
    const tokens = new Tokenizer(source).tokenize();
    new Parser(tokens).parse();
    parseSamples.push(performance.now() - t0);
  }

  return { render: stats(renderSamples), parse: stats(parseSamples) };
}

console.log("==================================================================");
console.log(" Nova Edit -> Preview Latency Breakdown");
console.log(` CPU: ${os.cpus()[0]?.model || "Unknown"} | Node ${process.version}`);
console.log(` Iterations: ${ITERATIONS} (+${WARMUP} warmup) per stage, per size`);
console.log("==================================================================");

const summaries = [];

for (const size of SIZES) {
  const source = generateNestedSource(size.layers);
  const nodes = countNodes(new Parser(new Tokenizer(source).tokenize()).parse().root);

  const projectDir = path.join(os.tmpdir(), `opencode`, `nova-editpreview-${size.name}-${Date.now()}`);
  fs.mkdirSync(path.join(projectDir, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(projectDir, "nova.project.json"),
    JSON.stringify({ name: "LatencyApp", version: "0.1.0", schemaVersion: 1, entry: "src/App.nv" }),
    "utf-8"
  );
  fs.writeFileSync(path.join(projectDir, "src", "App.nv"), source, "utf-8");

  ProjectPipeline.clearCache();

  const http = await measureHttpRoundTrip(projectDir);
  const cpu = await measurePipelineCpu(projectDir);
  const { render, parse } = measureRenderAndParse(source);

  const httpOverheadP50 = http.total.p50 - cpu.p50;
  const modelValidateIoP50 = cpu.p50 - render.p50;

  console.log(`\n--- ${size.name} project (${nodes} nodes, ${source.length} chars) ---`);
  console.log(`  HTTP round trip (edit + preview)  p50 ${ms(http.total.p50)}  p95 ${ms(http.total.p95)}`);
  console.log(`    ├─ op POST alone                p50 ${ms(http.op.p50)}  p95 ${ms(http.op.p95)}`);
  console.log(`    └─ GET / preview alone          p50 ${ms(http.get.p50)}  p95 ${ms(http.get.p95)}`);
  console.log(`  Pipeline CPU (new revision)       p50 ${ms(cpu.p50)}  p95 ${ms(cpu.p95)}`);
  console.log(`    └─ Render alone                 p50 ${ms(render.p50)}  p95 ${ms(render.p95)}`);
  console.log(`  Parse cold (tokenize + parse)     p50 ${ms(parse.p50)}  p95 ${ms(parse.p95)}`);
  console.log(`  ------------------------------------------------------------`);
  console.log(`  Derived: HTTP overhead            p50 ${ms(httpOverheadP50)}`);
  console.log(`  Derived: Model + validate + IO    p50 ${ms(modelValidateIoP50)}`);

  summaries.push({ size: size.name, nodes, http, cpu, render, parse, httpOverheadP50, modelValidateIoP50 });

  fs.rmSync(projectDir, { recursive: true, force: true });
}

console.log("\n==================================================================");
console.log(" Verdict (p50)");
console.log("==================================================================");
console.log(" size    nodes   httpRT    opPOST   GET/     pipeCPU   render    parse    httpOverhead");
for (const s of summaries) {
  const row = [
    s.size.padEnd(7),
    String(s.nodes).padEnd(7),
    ms(s.http.total.p50).padEnd(9),
    ms(s.http.op.p50).padEnd(8),
    ms(s.http.get.p50).padEnd(8),
    ms(s.cpu.p50).padEnd(9),
    ms(s.render.p50).padEnd(9),
    ms(s.parse.p50).padEnd(8),
    ms(s.httpOverheadP50),
  ].join(" ");
  console.log(` ${row}`);
}

const large = summaries[summaries.length - 1];
const renderShare = (large.render.p50 / large.http.total.p50) * 100;
const overheadShare = (large.httpOverheadP50 / large.http.total.p50) * 100;
console.log(`\n Largest project: render is ${renderShare.toFixed(1)}% of the round trip;`);
console.log(` HTTP + op overhead is ${overheadShare.toFixed(1)}% of the round trip.`);
console.log("==================================================================\n");
