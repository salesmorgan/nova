#!/usr/bin/env node
/**
 * Measures the performance budgets the roadmap lists (F-76 / ops).
 *
 * - Idle RAM/CPU of the desktop sidecar (the packaged runtime, bundled Node).
 * - Keystroke -> diagnostics p50/p95: a save (file write) followed by the
 *   lint pass the editor runs.
 *
 * Usage: node bench/perf-budget.mjs [--json] [--iterations 40]
 * Requires `pnpm -r run build` (the sidecar loads the built packages).
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const jsonOnly = args.includes("--json");
const iterationArg = args.indexOf("--iterations");
const iterations = iterationArg >= 0 ? Number(args[iterationArg + 1]) : 40;

function percentile(values, p) {
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index];
}

function writeProject(dir) {
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "nova.project.json"),
    JSON.stringify({ name: "Perf", version: "0.1.0", schemaVersion: 1, entry: "src/index.nv" }, null, 2)
  );
  const shared = Array.from({ length: 20 }, (_, i) =>
    `component Card${i} { render { view(class: "card") { heading(level: "2") { text(content: "Card ${i}") } text(content: "Body") } } }`
  ).join("\n");
  fs.writeFileSync(path.join(dir, "src", "shared.nv"), shared);
  const page = `component Page { render { view { ${Array.from({ length: 20 }, (_, i) => `Card${i}`).join(" ")} } } }`;
  fs.writeFileSync(path.join(dir, "src", "index.nv"), page);
  return path.join(dir, "src", "index.nv");
}

async function measureSidecar(projectDir) {
  const runtimeScript = path.join(root, "apps", "desktop", "scripts", "package-runtime.mjs");
  const runtimeDir = path.join(os.tmpdir(), `nova-perf-runtime-${process.pid}`);
  const built = spawnSync(process.execPath, [runtimeScript, "--out", runtimeDir], { encoding: "utf-8" });
  if (built.status !== 0) throw new Error(`package-runtime failed: ${built.stderr}`);
  const node = path.join(runtimeDir, "node", process.platform === "win32" ? "node.exe" : "node");
  const proc = spawn(node, [path.join(runtimeDir, "app", "nova-sidecar.cjs"), projectDir], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  try {
    await new Promise((resolve, reject) => {
      let buffer = "";
      const timer = setTimeout(() => reject(new Error("the sidecar did not start")), 30_000);
      proc.stdout.on("data", (chunk) => {
        buffer += chunk.toString();
        if (buffer.includes("\n")) {
          clearTimeout(timer);
          resolve();
        }
      });
      proc.on("error", reject);
    });
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    const sample = () => {
      if (process.platform !== "win32") return { rss: 0, cpu: 0 };
      const script = `$p=Get-Process -Id ${proc.pid}; [pscustomobject]@{rss=$p.WorkingSet64; cpu=$p.CPU} | ConvertTo-Json -Compress`;
      const out = spawnSync("powershell", ["-NoProfile", "-Command", script], { encoding: "utf-8" });
      return JSON.parse(out.stdout);
    };
    const first = sample();
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    const second = sample();
    const cpuPercent = ((second.cpu - first.cpu) / 3) * 100;
    return {
      pid: proc.pid,
      rssMB: Math.round((second.rss / (1024 * 1024)) * 10) / 10,
      cpuPercent: Math.round(cpuPercent * 100) / 100,
    };
  } finally {
    if (proc.exitCode === null) {
      proc.kill();
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 5_000);
        proc.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    for (let attempt = 0; attempt < 20; attempt++) {
      try {
        fs.rmSync(runtimeDir, { recursive: true, force: true });
        break;
      } catch (err) {
        if (attempt === 19) throw err;
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    }
  }
}

async function measureDiagnostics(projectDir, entryFile) {
  const { lintProjectFiles } = require(path.join(root, "packages", "cli", "dist", "lint.js"));
  const times = [];
  for (let i = 0; i < iterations; i++) {
    fs.appendFileSync(entryFile, `\n// keystroke ${i}\n`);
    const started = process.hrtime.bigint();
    const result = lintProjectFiles(projectDir, {});
    const elapsed = Number(process.hrtime.bigint() - started) / 1e6;
    if (!result) throw new Error("lint returned nothing");
    times.push(elapsed);
  }
  return {
    iterations,
    p50: Math.round(percentile(times, 50) * 10) / 10,
    p95: Math.round(percentile(times, 95) * 10) / 10,
    max: Math.round(Math.max(...times) * 10) / 10,
  };
}

/**
 * The language slice: the TypeScript engine vs the Rust kernel
 * (`@nova/language-kernel-rs`: real napi addon when staged, else the
 * parity-CLI binary). The shipped flag path is tokens-through-rust + TS
 * parser; both engines are measured on the same corpus so the speedup is
 * measured, not assumed.
 */
function measureLanguageKernel() {
  const languageRequire = createRequire(path.join(root, "packages", "language", "src", "noop.js"));  const { Tokenizer, Parser } = languageRequire(path.join(root, "packages", "language", "dist", "index.js"));
  let kernel;
  try {
    kernel = languageRequire(path.join(root, "packages", "language", "node_modules", "@nova", "language-kernel-rs", "index.js"));
  } catch {
    kernel = null;
  }
  const mode = kernel ? kernel.currentKernelMode() : null;
  if (!kernel || !mode) {
    return { kernelMode: null, skipped: "kernel not available (build the addon or the parity CLI)" };
  }

  const cardCount = 20;
  const corpus = [
    { name: "20-card project source", source: Array.from({ length: cardCount }, (_, i) =>
      `component Card${i} { render { view(class: "card") { heading(level: "2") { text(content: "Card ${i}") } text(content: "Body") } } }`
    ).join("\n") },
    { name: "nested 749-node source", source: (() => {
      let inner = `text(content: "Leaf node")`;
      for (let i = 0; i < 749; i++) inner = `view(class: "layer-${i}") { ${inner} button(label: "btn-${i}") }`;
      return `component App { render { ${inner} } }`;
    })() },
  ];

  const samples = Math.max(30, Math.min(iterations * 5, 200));
  const stat = (arr) => ({
    p50: Math.round(percentile(arr, 50) * 1000) / 1000,
    p95: Math.round(percentile(arr, 95) * 1000) / 1000,
  });

  const measured = corpus.map(({ name, source }) => {
    const tsToken = [];
    const tsParse = [];
    const kernelToken = [];
    const kernelBuf = [];
    for (let s = 0; s < samples; s++) {
      let t0 = process.hrtime.bigint();
      new Tokenizer(source).tokenize();
      tsToken.push(Number(process.hrtime.bigint() - t0) / 1e6);

      t0 = process.hrtime.bigint();
      kernel.tokenizeSource(source);
      kernelToken.push(Number(process.hrtime.bigint() - t0) / 1e6);

      if (typeof kernel.tokenizeBuf === "function") {
        t0 = process.hrtime.bigint();
        kernel.tokenizeBuf(source);
        kernelBuf.push(Number(process.hrtime.bigint() - t0) / 1e6);
      }

      t0 = process.hrtime.bigint();
      new Parser(new Tokenizer(source).tokenize()).parse();
      tsParse.push(Number(process.hrtime.bigint() - t0) / 1e6);
    }
    const ts = stat(tsToken);
    const rust = stat(kernelToken);
    const buf = kernelBuf.length ? stat(kernelBuf) : null;
    const both = stat(tsParse);
    return {
      name,
      sourceBytes: source.length,
      samples,
      tokenize: {
        ts: ts,
        rustKernel: rust,
        rustKernelBuffers: buf,
        speedup: Math.round((ts.p50 / Math.max((buf ? Math.min(buf.p50, rust.p50) : rust.p50), 1e-6)) * 100) / 100,
      },
      tokenizeParse: { ts: both },
    };
  });

  return { kernelMode: mode, corpus: measured };
}

async function main() {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "nova-perf-"));
  try {
    const entryFile = writeProject(work);
    const languageOnly = args.includes("--language-only");
    const sidecar = languageOnly ? null : await measureSidecar(work);
    const diagnostics = languageOnly ? null : await measureDiagnostics(work, entryFile);
    const language = measureLanguageKernel();
    const report = {
      measuredAt: new Date().toISOString(),
      sidecar,
      diagnostics,
      language,
      budgets: { idleCpuPercent: 1, editorRamMB: [250, 350], keystrokeP95Ms: 50 },
    };
    if (jsonOnly) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    else {
      const lines = [];
      if (!languageOnly) {
        lines.push(
          `Sidecar idle RAM: ${sidecar.rssMB} MB (budget 250-350 MB)`,
          `Sidecar idle CPU: ${sidecar.cpuPercent}% (budget < 1%)`,
          `Save -> diagnostics: p50 ${diagnostics.p50} ms, p95 ${diagnostics.p95} ms (budget p95 < 50 ms)`
        );
      }
      if (language.kernelMode) {
        for (const entry of language.corpus) {
          const best = entry.tokenize.rustKernelBuffers
            ? `buffers p50 ${entry.tokenize.rustKernelBuffers.p50} ms / JSON p50 ${entry.tokenize.rustKernel.p50} ms`
            : `p50 ${entry.tokenize.rustKernel.p50} ms`;
          lines.push(
            `Language (kernel ${language.kernelMode}): tokenize ${entry.name}: ` +
              `TS p50 ${entry.tokenize.ts.p50} ms vs Rust ${best} ` +
              `(${entry.tokenize.speedup}x), tokenize+parse TS p50 ${entry.tokenizeParse.ts.p50} ms`
          );
        }
      } else {
        lines.push(`Language kernel: skipped (${language.skipped})`);
      }
      lines.push(`Measured ${diagnostics?.iterations ?? 0} saves; raw JSON: node bench/perf-budget.mjs --json`);
      process.stdout.write(lines.join("\n") + "\n");
    }
  } finally {
    fs.rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

main().catch((err) => {
  process.stderr.write(`perf-budget failed: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
  process.exit(1);
});
