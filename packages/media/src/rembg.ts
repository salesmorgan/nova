// MED-03: the first shipping background-removal adapter.
//
// The philosophy is "host, not build an engine": the models and runtimes stay
// out of Nova. `rembg` is the smallest, most available self-hosted cutout
// runtime (a pip install) that writes a PNG with alpha. Like every external
// tool in the pipeline (FFmpeg, gltf-transform), the adapter
//   1. probes the tool up front and reports an actionable config error,
//   2. plans the argv, and runs the tool **without a shell**, so nothing from
//      the environment is interpreted as a command,
//   3. hands the bytes back - storage, cache and "the original is kept" stay
//      in the pipeline (cutout.ts / index.ts).

import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  BackgroundRemovalAdapter,
  BackgroundRemovalResult,
  registerBackgroundRemovalAdapter,
} from "./cutout.js";

export interface RembgAdapterOptions {
  /** The `rembg` command (default "rembg"). `rembg-cli` is accepted too. */
  tool?: string;
  /** The model the runtime should use (default u2net: general-purpose). */
  model?: string;
  /**
   * Optional path (or extra words) inserted after the tool itself - the
   * escape hatch for Windows `.cmd` shims (invoked under node as
   * `node <rembg-cli.js>`) or wrapper scripts.
   */
  toolArg?: string;
}

/** The planned invocation, minus the argv (the caller runs it). */
export interface RembgPlan {
  command: string;
  args: string[];
  input: string;
  output: string;
  model: string;
}

/**
 * The tool-arg words. The value is one word (a wrapper path - spaces intact)
 * unless it contains double quotes, in which case it is those words.
 *
 *   "node cli.js"           -> ["node", "cli.js"]
 *   C:\Program Files\mi.js  -> ["C:\Program Files\mi.js"]
 */
export function splitToolArg(toolArg: string): string[] {
  if (!toolArg.includes('"')) return [toolArg.trim()];
  const words: string[] = [];
  let word = "";
  let quoted = false;
  for (let i = 0; i < toolArg.length; i++) {
    const char = toolArg[i];
    if (char === '"' && toolArg[i - 1] !== "\\") {
      quoted = !quoted;
      continue;
    }
    if (char === "\\" && toolArg[i + 1] === '"') continue;
    if (char === " " && !quoted && word) {
      words.push(word);
      word = "";
      continue;
    }
    word += char;
  }
  if (word) words.push(word);
  return words.filter(Boolean);
}

/** `rembg i <input> <output> --model <model>` (alpha-matting off: default). */
export function planRembg(inputPaths: string[], outputDir: string, options: RembgAdapterOptions = {}): RembgPlan {
  const tool = options.tool ?? "rembg";
  const toolArg = options.toolArg?.trim();
  const model = options.model?.trim() || "u2net";
  const input = path.resolve(inputPaths[0]);
  const output = path.join(
    path.resolve(outputDir),
    `${path.basename(input, path.extname(input)) || "cutout"}-cutout.png`
  );
  const args: string[] = toolArg ? splitToolArg(toolArg) : [];
  args.push("i", input, output, "--model", model);
  return { command: tool, args, input, output, model };
}

/** The versions the probe reports (tool version + the model it serves). */
export interface RembgProbe {
  ok: boolean;
  version: string;
  message: string;
}

/** Probe the tool: a check that did not run must not look like a pass. */
export function probeRembg(options: RembgAdapterOptions = {}): Promise<RembgProbe> {
  const tool = options.tool ?? "rembg";
  const toolArg = options.toolArg?.trim();
  const args: string[] = toolArg ? splitToolArg(toolArg) : [];
  args.push("--version");
  return new Promise((resolve) => {
    execFile(tool, args, { encoding: "utf-8", timeout: 30_000 }, (err, stdout, stderr) => {
      if (err || !stdout) {
        resolve({
          ok: false,
          version: "",
          message:
            `The background-removal runtime is not reachable (${tool}${toolArg ? ` ${toolArg}` : ""}).` +
            " Install it with `pip install rembg`, then: rembg --version.",
        });
        return;
      }
      const version = String(stdout).trim();
      resolve({ ok: true, version, message: version });
    });
  });
}

/**
 * The `rembg` adapter. One invocation per call (the CLI process model), and
 * the inputs never touch a shell.
 */
export class RembgBackgroundRemovalAdapter implements BackgroundRemovalAdapter {
  readonly id: string;
  private readonly options: RembgAdapterOptions;

  constructor(options: RembgAdapterOptions = {}) {
    this.options = options;
    this.id = options.model ? `rembg-${options.model}` : "rembg";
  }

  async removeBackground(input: Uint8Array): Promise<BackgroundRemovalResult> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nova-rembg-"));
    process.on("exit", () => {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        /* removing the temp dir is best effort */
      }
    });
    const isPng =
      input.length > 8 && input[0] === 0x89 && input[1] === 0x50 && input[2] === 0x4e && input[3] === 0x47;
    const inputExt = isPng ? "png" : "image";
    const inputPath = path.join(dir, `input.${inputExt}`);
    const outputPath = path.join(dir, "cutout.png");
    fs.writeFileSync(inputPath, input);

    const tool = this.options.tool ?? "rembg";
    const toolArg = this.options.toolArg?.trim();
    const model = this.options.model?.trim() || "u2net";
    const args: string[] = toolArg ? splitToolArg(toolArg) : [];
    args.push("i", inputPath, outputPath, "--model", model);

    const run = () =>
      new Promise<void>((resolve, reject) => {
        execFile(tool, args, { timeout: 15 * 60 * 1000, maxBuffer: 4 * 1024 * 1024, cwd: dir }, (error, stdout, stderr) => {
          if (error !== null) {
            const code = (error as { code?: number | string }).code;
            if (code === "ENOENT") {
              reject(
                new Error(
                  `The rembg runtime is not reachable (${tool}). Install it with \`pip install rembg\`, then check: ${tool} --version.`
                )
              );
              return;
            }
            reject(
              new Error(
                `rembg failed (${code ?? error.message}).` +
                  (stderr ? ` The tool said: ${String(stderr).trim().slice(0, 300)}` : "")
              )
            );
            return;
          }
          void stdout;
          if (!fs.existsSync(outputPath)) {
            reject(new Error("rembg wrote no cutout file (unexpected runtime output)."));
            return;
          }
          resolve();
        });
      });

    await run();
    const bytes = fs.readFileSync(outputPath);
    return { bytes, model: `${model}` };
  }
}

/** The module-level registration state: one adapter per id, ever replaced. */
const registered = new Map<string, RembgBackgroundRemovalAdapter>();

/**
 * Register the adapter (or replace with one built from the newer options).
 * The CLI layer uses it when `--adapter rembg` is named.
 */
export function ensureRembgAdapter(options: RembgAdapterOptions = {}): RembgBackgroundRemovalAdapter {
  const id = options.model ? `rembg-${options.model}` : "rembg";
  const adapter = new RembgBackgroundRemovalAdapter(options);
  const previous = registered.get(id);
  registered.set(id, adapter);
  registerBackgroundRemovalAdapter(adapter);
  void previous;
  return adapter;
}
