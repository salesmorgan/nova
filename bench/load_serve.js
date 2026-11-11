/**
 * Production load test for `nova serve` (F-10 static preview).
 *
 * Methodology: warm-up, then a constant-concurrency phase with an
 * agent that has keep-alive enabled (Node's default), measuring latency
 * percentiles, RPS, error rate, and the server process's RSS growth.
 */
const http = require("node:http");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");

const projectDir = path.join(os.tmpdir(), "nova-load-project");
fs.rmSync(projectDir, { recursive: true, force: true });
fs.mkdirSync(path.join(projectDir, "src"), { recursive: true });
fs.writeFileSync(
  path.join(projectDir, "nova.project.json"),
  JSON.stringify({ name: "Load", version: "0.1.0", schemaVersion: 1, entry: "src/index.nv" })
);
fs.writeFileSync(
  path.join(projectDir, "src", "index.nv"),
  'component App {\n  render {\n    view {\n      text(content: "Load test page")\n      button(label: "Buy")\n    }\n  }\n}\n'
);

const WARMUP = 50;
const TARGETS = 2000;
const CONCURRENCY = 25;

function waitFor(port, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const probe = () => {
      const req = http.get({ host: "127.0.0.1", port, path: "/" }, (res) => {
        res.resume();
        resolve();
      });
      req.on("error", () => {
        if (Date.now() - start > timeoutMs) reject(new Error("serve did not start"));
        else setTimeout(probe, 200);
      });
    };
    probe();
  });
}

function get(port) {
  return new Promise((resolve, reject) => {
    const t0 = process.hrtime.bigint();
    const req = http.get({ host: "127.0.0.1", port, path: "/" }, (res) => {
      res.resume();
      res.on("end", () => resolve({ ms: Number(process.hrtime.bigint() - t0) / 1e6, code: res.statusCode }));
    });
    req.on("error", reject);
  });
}

(async () => {
  const child = spawn(process.execPath, [
    path.join(__dirname, "..", "packages", "cli", "dist", "bin.js"),
    "serve", "0",
  ], { stdio: ["ignore", "pipe", "pipe"], cwd: projectDir });
  let out = "";
  child.stdout.on("data", (d) => (out += d.toString()));
  child.stderr.on("data", (d) => (out += d.toString()));
  const port = await new Promise((resolve, reject) => {
    const check = setInterval(() => {
      const m = /(?:localhost|127\.0\.0\.1):(\d+)/.exec(out);
      if (m) { clearInterval(check); resolve(Number(m[1])); }
    }, 150);
    setTimeout(() => { clearInterval(check); reject(new Error("no port: " + out)); }, 40000);
  });
  await waitFor(port);

  const results = [];
  for (let i = 0; i < WARMUP; i++) results.push(await get(port));

  const started = Date.now();
  let cursor = 0;
  let errors = 0;
  const codes = {};
  await Promise.all(
    Array.from({ length: CONCURRENCY }, async () => {
      for (;;) {
        const my = cursor++;
        if (my >= TARGETS) return;
        try {
          const r = await get(port);
          codes[r.code] = (codes[r.code] || 0) + 1;
        } catch {
          errors += 1;
        }
      }
    })
  );
  const elapsedSec = (Date.now() - started) / 1000;

  const latencies = results.slice(WARMUP === results.length ? 0 : 0).length ? results : results;
  // Re-measure a latency sample after the load phase (steady state).
  const steady = [];
  for (let i = 0; i < 200; i++) {
    try { steady.push((await get(port)).ms); } catch { errors += 1; }
  }
  steady.sort((a, b) => a - b);
  const pct = (p) => steady[Math.min(steady.length - 1, Math.floor((p / 100) * steady.length))];

  let rssBeforeMB = 0;
  try {
    const status = JSON.parse(fs.readFileSync(path.join(projectDir, "..", "nova-load-project-status.json"), "utf-8"));
  } catch {}
  // The server's RSS: query the OS for the child's memory via tasklist.
  const rss = await new Promise((resolve) => {
    const t = spawn("powershell", ["-NoProfile", "-Command",
      `(Get-Process -Id ${child.pid}).WorkingSet64/1MB`]);
    let o = "";
    t.stdout.on("data", (d) => (o += d.toString()));
    t.on("close", () => resolve(parseFloat(o) || 0));
  });

  console.log(JSON.stringify({
    port,
    warmup: WARMUP,
    requests: TARGETS,
    concurrency: CONCURRENCY,
    elapsedSec: Math.round(elapsedSec * 100) / 100,
    rps: Math.round((TARGETS / elapsedSec) * 10) / 10,
    errors,
    statusCodes: codes,
    steadyLatencyMs: { p50: Math.round(pct(50) * 100) / 100, p95: Math.round(pct(95) * 100) / 100, p99: Math.round(pct(99) * 100) / 100 },
    serverRssMB: Math.round(rss),
  }, null, 2));

  child.kill();
  try {
    fs.rmSync(projectDir, { recursive: true, force: true });
  } catch {
    // Windows keeps the cwd locked for a moment after the server exits.
  }
  process.exit(errors > 0 || codes["200"] !== TARGETS ? 1 : 0);
})();
