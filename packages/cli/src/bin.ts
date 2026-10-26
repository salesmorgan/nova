#!/usr/bin/env node

/**
 * Nova CLI Entry Point
 */

import * as path from "node:path";
import * as fs from "node:fs";
import { fontsListResult, fontAddResult } from "./fonts.js";
import { a11yProjectResult } from "./a11y.js";
import { pluginsListResult } from "./plugins.js";
import {
  initProject,
  initProjectResult,
  checkProjectResult,
  securityProjectResult,
  watchProject,
  doctorProject,
  buildProject,
  buildProjectResult,
  buildProjectResultAsync,
  exportProject,
  exportProjectResult,
  exportProjectResultAsync,
  serveProject,
  devProject,
  diagnosticsProject,
  explainDiagnosticCode,
  fixProject,
  assetsProject,
  deployProjectResult,
  deployListResult,
  deployRollbackResult,
  addPackageResult,
  listPackagesResult,
  removePackageResult,
  packagesPermissionsResult,
  mediaProject,
  mediaStreamProject,
  mediaSpriteProject,
  mediaAudioProject,
  mediaModelProject,
  mediaModelOptimizeProject,
  mediaCutoutProject,
  runLspServer,
  runMcpServer,
  NOVA_VERSION,
} from "./index.js";
import { contractCheckResult, contractGenerateResult } from "./contract.js";
import { formatProjectFiles, formatResultOutput } from "./fmt.js";
import { lintProjectFiles } from "./lint.js";
import { loadDeployConfig, applyEnvironmentConfig } from "./deploy.js";
import { updateCommandResult, renderUpdateCheck } from "./update.js";
import {
  StaticPreviewServer,
  slugifyBranch,
  branchPreviewDir,
  listBranchPreviews,
  loadGitBranch,
  writePreviewMetadata,
} from "@nova/web-engine";

const args = process.argv.slice(2);
const command = args[0];

function printHelp() {
  console.log(`
Nova CLI - Lightweight Developer Toolchain

Usage:
  nova <command> [arguments]

Commands:
  init <name>       Initialize a new Nova project (--template classic|blank|landing|blog; alias: nova new)
  check             Check current directory project syntax and diagnostics
  doctor            Inspect environment, manifest, permissions, cache, diagnostics
  diagnostics       Print project diagnostics (--format=text|json|sarif)
  explain <code>    Explain a diagnostic code, or --list all codes
  contract           The API contract (generate from OpenAPI, or check)
    generate <openapi.json>  Write the contract of the project
    check                    Check the contract of the project
  fix               List/apply quick fixes (--apply, --include-review)
  assets            List/import/remove project assets (see Assets options)
  security          Scan for secrets and dependency risks (see Security options)
  add <package>     Install a package into the project (never runs install scripts)
  --dev             Add it as a development dependency
  --scaffold [name] Also scaffold src/islands/<name>.ts importing the package
                    (F-54: 'nova add three --scaffold model-viewer')
  packages          List or remove the packages of the project
                    (list, remove, permissions)
  fonts             List the font catalog, or self-host a family
                    (list, add <family> [--weight 400])
  a11y              Audit the project for accessibility problems
                    (--json, --strict)
  plugins           List the plugins, what they declare and what was approved
                    (list)
  deploy            Publish the project (see Deploy options)
  lsp               Start the Nova language server on stdio (JSON-RPC for editors)
  mcp               Start the Nova MCP server on stdio (tools for AI agents)
  build             Compile .nv component into HTML/CSS (--minify, --optimize-assets, --split)
  export            Export production single-page build (--minify, --optimize-assets, --split,
                    --incremental, F-10 ISR)
                    (--branch <name> exports a per-branch preview instead, F-63)
  serve             Serve a finished static export (nova serve [port] [--outdir dist]
                    [--revalidate <sec>, or '/pattern=<sec>' per route, F-10 v2; --ssr '/pattern' computes those routes per request (F-11 v3)]
                    [--split] [--minify] [--optimize-assets] [--incremental])
  update            Check the signed update manifest, and with --apply download
                    and launch this platform's installer (F-76)
                    (--manifest <url>, --public-key <file|pem>, --current-version <v>,
                     --platform <os-arch>, --apply, --json, --allow-unsigned)
  dev               Start lightweight local preview server [--env <name>] [--replay]:
                  --replay records consent-gated session replays into the preview's
                  observability API (GET /__nova_api/replay)
  preview           Serve the export of a branch (--branch <name>, --port, --list, F-63)
  lint              Lint .nv sources (parse, a11y and structural rules)
  fmt               Format .nv sources (--check is a dry-run)
  version           Print Nova version
  help              Show this help message

Check options:
  --watch, -w         Re-check on file changes until Ctrl+C
  --strict, --ci      Fail (exit 1) when any warning is present
  --max-warnings <n>  Fail (exit 1) when warnings exceed n
  --quiet, -q         Only print errors

Doctor options:
  --json              Emit the report as JSON

Diagnostics options:
  --format=<fmt>    Output format: text (default), json or sarif
  --out <file>      Write the report to a file instead of stdout
  --quiet, -q       Only report errors in text output
  --verbose         Include messages, related locations and fixes
  --strict, --ci    Fail (exit 1) when any warning is present
  --max-warnings <n>  Fail (exit 1) when warnings exceed n

Fix options:
  --apply           Apply all safe quick fixes (default is dry-run)
  --include-review  Also apply review-risk fixes (preview required by default)
  --code <CODE>     Only consider fixes for a specific diagnostic code
  --json            Emit the fix plan/result as JSON
  --max-fixes <n>   Safety cap on the number of fixes applied (default 100)

Assets options:
  list (default)    Show the asset index with unused/duplicate detection
  --unused          Only list unused assets
  --duplicates      Group duplicate assets
  --json            Emit the result as JSON
  import <file...>  Copy local files into the project assets directory
  remove <path>     Remove an asset (refused if referenced; --force to override)
  --name <name>     import: store a single file under this name
  --subdir <dir>    import: place the file under a subdirectory of assets/
  --force           remove: delete even when still referenced

Media options:
  ladder <image>    Generate a responsive image ladder (hash-addressed variants
                    under assets/images) and print the <picture> markup
  --widths <list>   Target widths in CSS pixels (comma separated)
  --formats <list>  Output formats: avif, webp, jpeg, png
  --quality <n>     Encoder quality (1-100)
  --retina          Also emit 2x variants
  --name <name>     Base name for the generated files
  --subdir <dir>    Subdirectory under assets/ (default images)
  --json            Emit the result as JSON
  hls <video>       Package a video as an adaptive stream (HLS: master playlist
                    + renditions + segments under assets/video)
  dash <video>      The same as HLS, packaged as MPEG-DASH (manifest.mpd)
  --widths <list>   The rendition widths in CSS pixels (comma separated)
  --segment-seconds <n>  The segment length (default 6)
  --name <name>     The directory name under assets/video/
  --subdir <dir>    Subdirectory under assets/ (default video)
  --json            Emit the result as JSON
  sprite <video>    Build a hover-preview sprite sheet (a grid of frames in one
                    image) and store it under assets/video/
  --frame-width <n> The width of one frame (default 160)
  --frame-height <n>  The height of one frame (default 90)
  --columns <n>     The number of columns (default 6)
  --rows <n>        The number of rows (default 5)
  --fps <n>         How many frames are sampled per second (default 1)
  --name <name>     The file name of the stored sheet
  --json            Emit the result as JSON
  audio <source>    Convert an audio file (or the audio of a video) to mp3, ogg
                    or m4a and store it under assets/audio/
  --preset <fmt>    mp3 (default), ogg or m4a
  --bitrate <rate>  e.g. 128k (default) up to 320k
  --start <s>       Trim: where the output starts
  --duration <s>    Trim: how long the output is
  --name <name>     The file name of the stored audio
  --json            Emit the result as JSON
  model <file>      Store a 3D model (GLB, glTF JSON or KTX 2.0) in the
                    hash-addressed store under assets/models (F-56); render it
                    from an island (F-54, 'nova add three --scaffold model-viewer')
  --json            Emit the result as JSON
  model-optimize <glb>  Run the 3D tool (gltf-transform) over a stored model:
                    Draco geometry compression + optional texture transcode
                    (F-56); the tool is external and not bundled
  --no-draco        Skip the Draco compression pass
  --texture-compress <fmt>  e.g. ktx2 or webp
  --tool <cmd>      Use another tool executable than gltf-transform
  --tool-arg <a>    Extra argument passed through to the tool (repeatable)
  --json            Emit the result as JSON
  cutout <image>    Remove the background of a stored image (MED-03);
                    --adapter builtin-chroma: built-in chroma fill (no installs,
                    works on even backgrounds), --adapter rembg: a pip-installed
                    segmentation model runtime (--model/--tool/--tool-arg);
                    the cutout is stored under assets/cutouts and the original
                    is kept (restorable)

Security options:
  secrets           Scan only the working tree for credentials
  deps              Scan only the dependencies and the lockfile
  --audit           Also run the package manager's dependency audit (network)
  --require-audit   Fail (exit 3) when the dependency audit could not run
  --json            Emit the result as JSON
  --strict, --ci    Fail (exit 1) when any warning is present
  --max-warnings <n>  Fail (exit 1) when warnings exceed n

MCP options:
  --stdio           Serve the MCP protocol on stdio (the default)
  --project <dir>   The project the tools operate on (default: the current directory)

Preview options:
  --branch <name>   The branch to preview (default: the current git branch)
  --list            Show the recorded branch previews as JSON
  --port <n>        The port of the static preview (default: auto-assign)
  --keep            Skip the re-export when this branch already has a preview

Deploy options:
  --target <id>     The target: vercel, netlify, cloudflare, github, s3, rsync
  --env <name>      The environment (default "production")
  --prod            Publish to production
  --minify          Minify the exported site
  --optimize-assets Generate the responsive image variants
  --split           Split the routes into their own chunks (F-07)
  --json            Emit the result as JSON
  list              Show the recorded releases
  rollback <id>     Publish a previous release again

  The environments live in nova.deploy.toml:
    [environments.production.vars]
    API_URL = "https://api.example.com"

  A finding can be accepted in nova.toml, but only with a documented reason:
    [[suppressions]]
    code = "NOVA-DEP-1002"
    reason = "sharp needs its install script to fetch the prebuilt binaries"
    expires = "2026-12-31"

Exit codes:
  0 success  1 policy violation  2 invocation/config error  3 internal failure
`);
}

switch (command) {
  case "init":
  case "new": {
    const projectName = args[1] || "my-nova-app";
    let template: string | undefined;
    for (let i = 2; i < args.length; i++) {
      if (args[i] === "--template" || args[i] === "-t") {
        template = args[i + 1];
        i++;
      }
    }
    const result = initProjectResult(process.cwd(), projectName, { template });
    if (!result.ok) process.exit(result.exitCode);
    break;
  }
  case "check": {
    let watch = false;
    let strict = false;
    let quiet = false;
    let maxWarnings: number | undefined;

    for (let i = 1; i < args.length; i++) {
      const arg = args[i];
      if (arg === "--watch" || arg === "-w") {
        watch = true;
      } else if (arg === "--strict" || arg === "--ci") {
        strict = true;
      } else if (arg === "--quiet" || arg === "-q") {
        quiet = true;
      } else if (arg === "--max-warnings" || arg.startsWith("--max-warnings=")) {
        const raw: string = arg.includes("=") ? arg.slice("--max-warnings=".length) : args[++i] ?? "";
        const parsed = Number(raw);
        if (raw === "" || !Number.isInteger(parsed) || parsed < 0) {
          process.stderr.write(`Error: Invalid --max-warnings '${raw}'. Expected a non-negative integer.\n`);
          process.exit(2);
        }
        maxWarnings = parsed;
      } else {
        process.stderr.write(`Error: Unknown option '${arg}' for 'nova check'.\n`);
        process.exit(2);
      }
    }

    const options = { strict, quiet, maxWarnings };

    if (watch) {
      let firstPass = true;
      const watcher = watchProject(process.cwd(), options, (result) => {
        if (!firstPass) {
          const time = new Date().toLocaleTimeString();
          process.stdout.write(`\n  -- re-checked ${time} --\n`);
        }
        firstPass = false;
        process.stdout.write(result.output);
      });
      const shutdown = () => {
        watcher.stop();
        process.exit(0);
      };
      process.once("SIGINT", shutdown);
      process.once("SIGTERM", shutdown);
      // The message is only printed once the watcher is really watching: a
      // change made before the initial scan finished would be missed.
      watcher.ready.then(() => {
        process.stdout.write(" Watching for changes (press Ctrl+C to stop)...\n");
      });
    } else {
      const result = checkProjectResult(process.cwd(), options);
      process.stdout.write(result.output);
      process.exit(result.exitCode);
    }
    // The break has to be outside the branch: inside it, the watch mode fell
    // through into the next command (`nova media --watch`).
    break;
  }
  case "media": {
    const rest = args.slice(1);
    const sub = rest[0];

    if (sub === "audio") {
      rest.shift();
      let source: string | undefined;
      let preset: string | undefined;
      let bitrate: string | undefined;
      let startSec: number | undefined;
      let durationSec: number | undefined;
      let name: string | undefined;
      let json = false;

      const readNumber = (raw: string | undefined, label: string): number => {
        const parsed = Number(raw);
        if (raw === undefined || raw === "" || !Number.isFinite(parsed)) {
          process.stderr.write(`Error: ${label} expects a number.\n`);
          process.exit(2);
        }
        return parsed;
      };

      for (let i = 0; i < rest.length; i++) {
        const arg = rest[i];
        if (arg === "--json") {
          json = true;
        } else if (arg === "--preset" || arg.startsWith("--preset=")) {
          const value = arg.includes("=") ? arg.slice("--preset=".length) : rest[++i];
          if (value !== "mp3" && value !== "ogg" && value !== "m4a") {
            process.stderr.write("Error: --preset expects mp3, ogg or m4a.\n");
            process.exit(2);
          }
          preset = value;
        } else if (arg === "--bitrate" || arg.startsWith("--bitrate=")) {
          const value = arg.includes("=") ? arg.slice("--bitrate=".length) : rest[++i];
          if (value === undefined || value === "" || !/^\d{2,3}k$/.test(value)) {
            process.stderr.write("Error: --bitrate expects a rate like 128k.\n");
            process.exit(2);
          }
          bitrate = value;
        } else if (arg === "--start" || arg.startsWith("--start=")) {
          startSec = readNumber(arg.includes("=") ? arg.slice("--start=".length) : rest[++i], "--start");
        } else if (arg === "--duration" || arg.startsWith("--duration=")) {
          durationSec = readNumber(arg.includes("=") ? arg.slice("--duration=".length) : rest[++i], "--duration");
        } else if (arg === "--name" || arg.startsWith("--name=")) {
          const value = arg.includes("=") ? arg.slice("--name=".length) : rest[++i];
          if (value === undefined || value === "") {
            process.stderr.write("Error: --name requires a value.\n");
            process.exit(2);
          }
          name = value;
        } else if (arg.startsWith("-")) {
          process.stderr.write(`Error: Unknown option '${arg}' for 'nova media audio'.\n`);
          process.exit(2);
        } else if (source === undefined) {
          source = arg;
        } else {
          process.stderr.write(`Error: Unexpected argument '${arg}' for 'nova media audio'.\n`);
          process.exit(2);
        }
      }

      mediaAudioProject(process.cwd(), {
        source,
        preset,
        bitrate,
        startSec,
        durationSec,
        name,
        json,
      })
        .then((res) => {
          if (res.configError !== undefined) {
            process.stderr.write(
              res.configError.endsWith("\n") ? res.configError : `${res.configError}\n`
            );
            process.exit(2);
          }
          process.stdout.write(res.output);
          process.exit(res.exitCode);
        })
        .catch((err: unknown) => {
          process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
          process.exit(3);
        });
      break;
    }

    if (sub === "model") {
      rest.shift();
      let source: string | undefined;
      let json = false;
      for (let i = 0; i < rest.length; i++) {
        const arg = rest[i];
        if (arg === "--json") {
          json = true;
        } else if (arg.startsWith("-")) {
          process.stderr.write(`Error: Unknown option '${arg}' for 'nova media model'.\n`);
          process.exit(2);
        } else if (source === undefined) {
          source = arg;
        } else {
          process.stderr.write(`Error: Unexpected argument '${arg}' for 'nova media model'.\n`);
          process.exit(2);
        }
      }
      mediaModelProject(process.cwd(), { source, json })
        .then((res) => {
          if (res.configError !== undefined) {
            process.stderr.write(
              res.configError.endsWith("\n") ? res.configError : `${res.configError}\n`
            );
            process.exit(2);
          }
          process.stdout.write(res.output);
          process.exit(res.exitCode);
        })
        .catch((err: unknown) => {
          process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
          process.exit(3);
        });
      break;
    }

    if (sub === "model-optimize") {
      rest.shift();
      let source: string | undefined;
      let json = false;
      let noDraco = false;
      let textureCompress: string | undefined;
      let toolCommand: string | undefined;
      let toolArgs: string[] = [];
      for (let i = 0; i < rest.length; i++) {
        const value = (flag: string): string | undefined =>
          rest[i].includes("=") ? rest[i].slice(flag.length + 2) : rest[++i];
        const arg = rest[i];
        if (arg === "--json") {
          json = true;
        } else if (arg === "--no-draco") {
          noDraco = true;
        } else if (arg === "--texture-compress" || arg.startsWith("--texture-compress=")) {
          textureCompress = value("texture-compress");
        } else if (arg === "--tool" || arg.startsWith("--tool=")) {
          toolCommand = value("tool");
        } else if (arg === "--tool-arg" || arg.startsWith("--tool-arg=")) {
          const v = value("tool-arg");
          if (v !== undefined && v !== "") toolArgs.push(v);
        } else if (arg.startsWith("-")) {
          process.stderr.write(`Error: Unknown option '${arg}' for 'nova media model-optimize'.\n`);
          process.exit(2);
        } else if (source === undefined) {
          source = arg;
        } else {
          process.stderr.write(`Error: Unexpected argument '${arg}' for 'nova media model-optimize'.\n`);
          process.exit(2);
        }
      }
      mediaModelOptimizeProject(process.cwd(), {
        source,
        json,
        noDraco,
        textureCompress,
        toolCommand,
        toolArgs,
      })
        .then((res) => {
          if (res.configError !== undefined) {
            process.stderr.write(
              res.configError.endsWith("\n") ? res.configError : `${res.configError}\n`
            );
            process.exit(2);
          }
          process.stdout.write(res.output);
          process.exit(res.exitCode);
        })
        .catch((err: unknown) => {
          process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
          process.exit(3);
        });
      break;
    }

    if (sub === "cutout") {
      rest.shift();
      let source: string | undefined;
      let json = false;
      let adapter: string | undefined;
      let tool: string | undefined;
      let toolArg: string | undefined;
      let model: string | undefined;
      for (let i = 0; i < rest.length; i++) {
        const arg = rest[i];
        if (arg === "--json") {
          json = true;
        } else if (arg === "--adapter" || arg.startsWith("--adapter=")) {
          adapter = arg.includes("=") ? arg.slice("--adapter=".length) : rest[++i];
        } else if (arg === "--tool" || arg.startsWith("--tool=")) {
          tool = arg.includes("=") ? arg.slice("--tool=".length) : rest[++i];
        } else if (arg === "--tool-arg" || arg.startsWith("--tool-arg=")) {
          toolArg = arg.includes("=") ? arg.slice("--tool-arg=".length) : rest[++i];
        } else if (arg === "--model" || arg.startsWith("--model=")) {
          model = arg.includes("=") ? arg.slice("--model=".length) : rest[++i];
        } else if (arg.startsWith("-")) {
          process.stderr.write(`Error: Unknown option '${arg}' for 'nova media cutout'.\n`);
          process.exit(2);
        } else if (source === undefined) {
          source = arg;
        } else {
          process.stderr.write(`Error: Unexpected argument '${arg}' for 'nova media cutout'.\n`);
          process.exit(2);
        }
      }
      mediaCutoutProject(process.cwd(), { source, adapter, tool, toolArg, model, json })
        .then((res) => {
          if (res.configError !== undefined) {
            process.stderr.write(
              res.configError.endsWith("\n") ? res.configError : `${res.configError}\n`
            );
            process.exit(2);
          }
          process.stdout.write(res.output);
          process.exit(res.exitCode);
        })
        .catch((err: unknown) => {
          process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
          process.exit(3);
        });
      break;
    }

    if (sub === "hls" || sub === "dash") {
      rest.shift();
      const format = sub === "dash" ? "dash" : "hls";
      let source: string | undefined;
      let name: string | undefined;
      let widths: string | undefined;
      let segmentSeconds: number | undefined;
      let subdir: string | undefined;
      let json = false;

      for (let i = 0; i < rest.length; i++) {
        const arg = rest[i];
        if (arg === "--json") {
          json = true;
        } else if (arg === "--name" || arg.startsWith("--name=")) {
          const value = arg.includes("=") ? arg.slice("--name=".length) : rest[++i];
          if (value === undefined || value === "") {
            process.stderr.write("Error: --name requires a value.\n");
            process.exit(2);
          }
          name = value;
        } else if (arg === "--widths" || arg.startsWith("--widths=")) {
          const value = arg.includes("=") ? arg.slice("--widths=".length) : rest[++i];
          if (value === undefined || value === "") {
            process.stderr.write("Error: --widths requires a value.\n");
            process.exit(2);
          }
          widths = value;
        } else if (arg === "--segment-seconds" || arg.startsWith("--segment-seconds=")) {
          const value = arg.includes("=") ? arg.slice("--segment-seconds=".length) : rest[++i];
          const parsed = Number(value);
          if (value === undefined || value === "" || !Number.isFinite(parsed) || parsed <= 0) {
            process.stderr.write("Error: --segment-seconds expects a positive number.\n");
            process.exit(2);
          }
          segmentSeconds = parsed;
        } else if (arg === "--subdir" || arg.startsWith("--subdir=")) {
          const value = arg.includes("=") ? arg.slice("--subdir=".length) : rest[++i];
          if (value === undefined || value === "") {
            process.stderr.write("Error: --subdir requires a value.\n");
            process.exit(2);
          }
          subdir = value;
        } else if (arg.startsWith("-")) {
          process.stderr.write(`Error: Unknown option '${arg}' for 'nova media ${format}'.\n`);
          process.exit(2);
        } else if (source === undefined) {
          source = arg;
        } else {
          process.stderr.write(`Error: Unexpected argument '${arg}' for 'nova media ${format}'.\n`);
          process.exit(2);
        }
      }

      mediaStreamProject(process.cwd(), {
        source,
        format,
        widths,
        segmentSeconds,
        name,
        subdir,
        json,
      })
        .then((res) => {
          if (res.configError !== undefined) {
            process.stderr.write(
              res.configError.endsWith("\n") ? res.configError : `${res.configError}\n`
            );
            process.exit(2);
          }
          process.stdout.write(res.output);
          process.exit(res.exitCode);
        })
        .catch((err: unknown) => {
          process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
          process.exit(3);
        });
      break;
    }

    if (sub === "sprite") {
      rest.shift();
      let source: string | undefined;
      let name: string | undefined;
      let subdir: string | undefined;
      let json = false;
      let frameWidth: number | undefined;
      let frameHeight: number | undefined;
      let columns: number | undefined;
      let rows: number | undefined;
      let framesPerSecond: number | undefined;

      const readNumber = (value: string | undefined, flag: string): number | undefined => {
        const parsed = Number(value);
        if (value === undefined || value === "" || !Number.isFinite(parsed) || parsed <= 0) {
          process.stderr.write(`Error: ${flag} expects a positive number.\n`);
          process.exit(2);
        }
        return parsed;
      };

      for (let i = 0; i < rest.length; i++) {
        const arg = rest[i];
        if (arg === "--json") {
          json = true;
        } else if (arg === "--name" || arg.startsWith("--name=")) {
          const value = arg.includes("=") ? arg.slice("--name=".length) : rest[++i];
          if (value === undefined || value === "") {
            process.stderr.write("Error: --name requires a value.\n");
            process.exit(2);
          }
          name = value;
        } else if (arg === "--subdir" || arg.startsWith("--subdir=")) {
          const value = arg.includes("=") ? arg.slice("--subdir=".length) : rest[++i];
          if (value === undefined || value === "") {
            process.stderr.write("Error: --subdir requires a value.\n");
            process.exit(2);
          }
          subdir = value;
        } else if (arg === "--frame-width" || arg.startsWith("--frame-width=")) {
          frameWidth = readNumber(
            arg.includes("=") ? arg.slice("--frame-width=".length) : rest[++i],
            "--frame-width"
          );
        } else if (arg === "--frame-height" || arg.startsWith("--frame-height=")) {
          frameHeight = readNumber(
            arg.includes("=") ? arg.slice("--frame-height=".length) : rest[++i],
            "--frame-height"
          );
        } else if (arg === "--columns" || arg.startsWith("--columns=")) {
          columns = readNumber(
            arg.includes("=") ? arg.slice("--columns=".length) : rest[++i],
            "--columns"
          );
        } else if (arg === "--rows" || arg.startsWith("--rows=")) {
          rows = readNumber(arg.includes("=") ? arg.slice("--rows=".length) : rest[++i], "--rows");
        } else if (arg === "--fps" || arg.startsWith("--fps=")) {
          framesPerSecond = readNumber(
            arg.includes("=") ? arg.slice("--fps=".length) : rest[++i],
            "--fps"
          );
        } else if (arg.startsWith("-")) {
          process.stderr.write(`Error: Unknown option '${arg}' for 'nova media sprite'.\n`);
          process.exit(2);
        } else if (source === undefined) {
          source = arg;
        } else {
          process.stderr.write(`Error: Unexpected argument '${arg}' for 'nova media sprite'.\n`);
          process.exit(2);
        }
      }

      mediaSpriteProject(process.cwd(), {
        source,
        frameWidth,
        frameHeight,
        columns,
        rows,
        framesPerSecond,
        name,
        subdir,
        json,
      })
        .then((res) => {
          if (res.configError !== undefined) {
            process.stderr.write(
              res.configError.endsWith("\n") ? res.configError : `${res.configError}\n`
            );
            process.exit(2);
          }
          process.stdout.write(res.output);
          process.exit(res.exitCode);
        })
        .catch((err: unknown) => {
          process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
          process.exit(3);
        });
      break;
    }

      if (sub !== "ladder") {
        process.stderr.write(
          `Error: Unknown 'nova media' subcommand '${sub ?? ""}'. Use ladder, audio, model, model-optimize, cutout, hls, dash or sprite.\n`
        );
      process.exit(2);
    }
    rest.shift();

    let source: string | undefined;
    let name: string | undefined;
    let widths: string | undefined;
    let formats: string | undefined;
    let quality: number | undefined;
    let retina = false;
    let subdir: string | undefined;
    let json = false;

    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === "--retina") {
        retina = true;
      } else if (arg === "--json") {
        json = true;
      } else if (arg === "--name" || arg.startsWith("--name=")) {
        const value = arg.includes("=") ? arg.slice("--name=".length) : rest[++i];
        if (value === undefined || value === "") {
          process.stderr.write("Error: --name requires a value.\n");
          process.exit(2);
        }
        name = value;
      } else if (arg === "--widths" || arg.startsWith("--widths=")) {
        const value = arg.includes("=") ? arg.slice("--widths=".length) : rest[++i];
        if (value === undefined || value === "") {
          process.stderr.write("Error: --widths requires a value.\n");
          process.exit(2);
        }
        widths = value;
      } else if (arg === "--formats" || arg.startsWith("--formats=")) {
        const value = arg.includes("=") ? arg.slice("--formats=".length) : rest[++i];
        if (value === undefined || value === "") {
          process.stderr.write("Error: --formats requires a value.\n");
          process.exit(2);
        }
        formats = value;
      } else if (arg === "--quality" || arg.startsWith("--quality=")) {
        const value = arg.includes("=") ? arg.slice("--quality=".length) : rest[++i];
        const parsed = Number(value);
        if (value === undefined || value === "" || !Number.isInteger(parsed) || parsed <= 0 || parsed > 100) {
          process.stderr.write("Error: --quality expects an integer between 1 and 100.\n");
          process.exit(2);
        }
        quality = parsed;
      } else if (arg === "--subdir" || arg.startsWith("--subdir=")) {
        const value = arg.includes("=") ? arg.slice("--subdir=".length) : rest[++i];
        if (value === undefined || value === "") {
          process.stderr.write("Error: --subdir requires a value.\n");
          process.exit(2);
        }
        subdir = value;
      } else if (arg.startsWith("-")) {
        process.stderr.write(`Error: Unknown option '${arg}' for 'nova media ladder'.\n`);
        process.exit(2);
      } else if (source === undefined) {
        source = arg;
      } else {
        process.stderr.write(`Error: Unexpected argument '${arg}' for 'nova media ladder'.\n`);
        process.exit(2);
      }
    }

    const result = mediaProject(process.cwd(), {
      source,
      name,
      widths,
      formats,
      quality,
      retina,
      subdir,
      json,
    });
    result
      .then((res) => {
        if (res.configError !== undefined) {
          process.stderr.write(
            res.configError.endsWith("\n") ? res.configError : `${res.configError}\n`
          );
          process.exit(2);
        }
        process.stdout.write(res.output);
        process.exit(res.exitCode);
      })
      .catch((err: unknown) => {
        process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
        process.exit(3);
      });
    break;
  }
  case "doctor": {
    const json = args.includes("--json");
    for (let i = 1; i < args.length; i++) {
      const arg = args[i];
      if (arg !== "--json") {
        process.stderr.write(`Error: Unknown option '${arg}' for 'nova doctor'.\n`);
        process.exit(2);
      }
    }
    const result = doctorProject(process.cwd(), { json });
    process.stdout.write(result.output);
    process.exit(result.exitCode);
    break;
  }
  case "security": {
    // `nova security` scans the working tree for secrets and for dependency
    // risks; `nova security secrets` / `nova security deps` narrow it down.
    let secrets: boolean | undefined;
    let dependencies: boolean | undefined;
    let audit = false;
    let requireAudit = false;
    let json = false;
    let strict = false;
    let maxWarnings: number | undefined;

    for (let i = 1; i < args.length; i++) {
      const arg = args[i];
      if (arg === "secrets") {
        secrets = true;
      } else if (arg === "deps" || arg === "dependencies") {
        dependencies = true;
      } else if (arg === "--audit") {
        audit = true;
      } else if (arg === "--require-audit") {
        audit = true;
        requireAudit = true;
      } else if (arg === "--json") {
        json = true;
      } else if (arg === "--strict" || arg === "--ci") {
        strict = true;
      } else if (arg === "--max-warnings" || arg.startsWith("--max-warnings=")) {
        const raw: string = arg.includes("=") ? arg.slice("--max-warnings=".length) : args[++i] ?? "";
        const parsed = Number(raw);
        if (raw === "" || !Number.isInteger(parsed) || parsed < 0) {
          process.stderr.write(`Error: Invalid --max-warnings '${raw}'. Expected a non-negative integer.\n`);
          process.exit(2);
        }
        maxWarnings = parsed;
      } else {
        process.stderr.write(`Error: Unknown option '${arg}' for 'nova security'.\n`);
        process.exit(2);
      }
    }

    const result = securityProjectResult(process.cwd(), {
      secrets,
      dependencies,
      audit,
      requireAudit,
      json,
      strict,
      maxWarnings,
    });
    process.stdout.write(result.output.endsWith("\n") ? result.output : `${result.output}\n`);
    if (!result.ok) process.exit(result.exitCode);
    break;
  }
  case "deploy": {
    // `nova deploy --target <id>` publishes the project; `nova deploy list`
    // shows the releases; `nova deploy rollback <id>` republishes one.
    const rest = args.slice(1);
    const sub = rest[0];

    if (sub === "list") {
      const result = deployListResult(process.cwd(), { json: rest.includes("--json") });
      process.stdout.write(result.output.endsWith("\n") ? result.output : `${result.output}\n`);
      if (!result.ok) process.exit(result.exitCode);
      break;
    }

    if (sub === "rollback") {
      const releaseId = rest[1];
      if (!releaseId) {
        process.stderr.write("Error: 'nova deploy rollback' requires a release id.\n");
        process.exit(2);
      }
      deployRollbackResult(process.cwd(), releaseId, { json: rest.includes("--json") })
        .then((result) => {
          if (result.configError !== undefined) {
            process.stderr.write(
              result.configError.endsWith("\n") ? result.configError : `${result.configError}\n`
            );
            process.exit(2);
          }
          process.stdout.write(result.output);
          process.exit(result.exitCode);
        })
        .catch((err: unknown) => {
          process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
          process.exit(3);
        });
      break;
    }

    let target: string | undefined;
    let environment: string | undefined;
    let production = false;
    let minify = false;
    let optimizeAssets = false;
    let split = false;
    let dryRun = false;
    let json = false;

    for (let i = 1; i < args.length; i++) {
      const arg = args[i];
      if (arg === "--target" || arg.startsWith("--target=")) {
        const value = arg.includes("=") ? arg.slice("--target=".length) : args[++i];
        if (value === undefined || value === "") {
          process.stderr.write("Error: --target requires a value.\n");
          process.exit(2);
        }
        target = value;
      } else if (arg === "--env" || arg.startsWith("--env=")) {
        const value = arg.includes("=") ? arg.slice("--env=".length) : args[++i];
        if (value === undefined || value === "") {
          process.stderr.write("Error: --env requires a value.\n");
          process.exit(2);
        }
        environment = value;
      } else if (arg === "--prod" || arg === "--production") {
        production = true;
      } else if (arg === "--minify") {
        minify = true;
      } else if (arg === "--optimize-assets") {
        optimizeAssets = true;
      } else if (arg === "--split") {
        split = true;
      } else if (arg === "--dry-run") {
        dryRun = true;
      } else if (arg === "--json") {
        json = true;
      } else {
        process.stderr.write(`Error: Unknown option '${arg}' for 'nova deploy'.\n`);
        process.exit(2);
      }
    }

    deployProjectResult(process.cwd(), {
      target,
      environment,
      production,
      minify,
      optimizeAssets,
      split,
      dryRun,
      json,
    })
      .then((result) => {
        if (result.configError !== undefined) {
          process.stderr.write(
            result.configError.endsWith("\n") ? result.configError : `${result.configError}\n`
          );
          process.exit(2);
        }
        process.stdout.write(result.output.endsWith("\n") ? result.output : `${result.output}\n`);
        if (!result.ok) process.exit(result.exitCode);
      })
      .catch((err: unknown) => {
        process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
        process.exit(3);
      });
    break;
  }
  case "add": {
    // `nova add @scope/pkg` installs a package into the project.
    let name: string | undefined;
    let spec: string | undefined;
    let dev = false;
    let json = false;
    let scaffold: string | undefined;

    for (let i = 1; i < args.length; i++) {
      const arg = args[i];
      if (arg === "--dev" || arg === "-D") {
        dev = true;
      } else if (arg === "--json") {
        json = true;
      } else if (arg === "--scaffold") {
        scaffold = "viewer";
      } else if (arg.startsWith("--scaffold=")) {
        scaffold = arg.slice("--scaffold=".length);
      } else if (arg.startsWith("-")) {
        process.stderr.write(`Error: Unknown option '${arg}' for 'nova add'.\n`);
        process.exit(2);
      } else if (name === undefined) {
        // `name@version` in one argument, or the version as a second one.
        const at = arg.lastIndexOf("@");
        if (at > 0) {
          name = arg.slice(0, at);
          spec = arg.slice(at + 1);
        } else {
          name = arg;
        }
      } else if (spec === undefined) {
        spec = arg;
      } else {
        process.stderr.write(`Error: Unexpected argument '${arg}' for 'nova add'.\n`);
        process.exit(2);
      }
    }

    if (!name) {
      process.stderr.write("Error: 'nova add' requires a package name.\n");
      process.exit(2);
    }

    const result = addPackageResult(process.cwd(), { name, spec, dev, json, scaffold });
    if (result.configError !== undefined) {
      process.stderr.write(
        result.configError.endsWith("\n") ? result.configError : `${result.configError}\n`
      );
      process.exit(2);
    }
    process.stdout.write(result.output.endsWith("\n") ? result.output : `${result.output}\n`);
    if (!result.ok) process.exit(result.exitCode);
    break;
  }
  case "packages": {
    // `nova packages list` / `nova packages remove <pkg>` / `nova packages permissions`
    const sub = args[1];
    if (sub === "list" || sub === undefined) {
      const result = listPackagesResult(process.cwd(), { json: args.includes("--json") });
      process.stdout.write(result.output.endsWith("\n") ? result.output : `${result.output}\n`);
      if (!result.ok) process.exit(result.exitCode);
      break;
    }
    if (sub === "permissions") {
      const result = packagesPermissionsResult(process.cwd(), { json: args.includes("--json") });
      process.stdout.write(result.output.endsWith("\n") ? result.output : `${result.output}\n`);
      if (!result.ok) process.exit(result.exitCode);
      break;
    }
    if (sub === "remove") {
      const name = args[2];
      if (!name) {
        process.stderr.write("Error: 'nova packages remove' requires a package name.\n");
        process.exit(2);
      }
      const result = removePackageResult(process.cwd(), { name, json: args.includes("--json") });
      if (result.configError !== undefined) {
        process.stderr.write(
          result.configError.endsWith("\n") ? result.configError : `${result.configError}\n`
        );
        process.exit(2);
      }
      process.stdout.write(result.output.endsWith("\n") ? result.output : `${result.output}\n`);
      if (!result.ok) process.exit(result.exitCode);
      break;
    }
    process.stderr.write(
      `Error: Unknown 'nova packages' subcommand '${sub}'. Use list or remove.\n`
    );
    process.exit(2);
    break;
  }
  case "fonts": {
    // `nova fonts list` / `nova fonts add <family>`
    const sub = args[1];
    if (sub === "list" || sub === undefined) {
      const result = fontsListResult(process.cwd(), { json: args.includes("--json") });
      process.stdout.write(result.output.endsWith("\n") ? result.output : `${result.output}\n`);
      if (!result.ok) process.exit(result.exitCode);
      break;
    }
    if (sub === "add") {
      const family = args[2];
      if (!family) {
        process.stderr.write("Error: 'nova fonts add' requires a family name.\n");
        process.exit(2);
      }
      const weightIndex = args.indexOf("--weight");
      const weight = weightIndex >= 0 ? Number(args[weightIndex + 1]) : undefined;
      fontAddResult(process.cwd(), { family, weight, json: args.includes("--json") })
        .then((result) => {
          if (!result.ok) {
            process.stderr.write(`Error: ${result.error || "Could not add the font."}\n`);
            process.exit(result.exitCode);
          }
          process.stdout.write(result.output.endsWith("\n") ? result.output : `${result.output}\n`);
        })
        .catch((err: any) => {
          process.stderr.write(`Error: ${err && err.message ? err.message : String(err)}\n`);
          process.exit(1);
        });
      break;
    }
    process.stderr.write(`Error: Unknown 'nova fonts' subcommand '${sub}'. Use list or add.\n`);
    process.exit(2);
    break;
  }
  case "plugins": {
    // `nova plugins list` - the plugins, what they declare and what was approved.
    const sub = args[1];
    if (sub === "list" || sub === undefined) {
      const result = pluginsListResult(process.cwd(), { json: args.includes("--json") });
      process.stdout.write(result.output.endsWith("\n") ? result.output : `${result.output}\n`);
      if (!result.ok) process.exit(result.exitCode);
      break;
    }
    process.stderr.write(`Error: Unknown 'nova plugins' subcommand '${sub}'. Use list.\n`);
    process.exit(2);
    break;
  }
  case "a11y": {
    // `nova a11y` - the accessibility audit, over the project's element trees.
    const target = args.find((arg) => !arg.startsWith("-") && arg !== "a11y");
    const result = a11yProjectResult(target ? path.resolve(process.cwd(), target) : process.cwd(), {
      json: args.includes("--json"),
      strict: args.includes("--strict"),
    });
    const stream = result.ok ? process.stdout : process.stderr;
    stream.write(result.output.endsWith("\n") ? result.output : `${result.output}\n`);
    if (!result.ok) process.exit(result.exitCode);
    break;
  }
  case "build": {
    const minify = args.includes("--minify");
    const optimizeAssets = args.includes("--optimize-assets");
    const split = args.includes("--split");
    if (minify || optimizeAssets || split) {
      // The image ladder is generated in the image worker, so an optimized
      // build is asynchronous.
      buildProjectResultAsync(process.cwd(), "dist", { minify, optimizeAssets, split })
        .then((result) => {
          if (!result.ok) process.exit(result.exitCode);
        })
        .catch((err: unknown) => {
          process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
          process.exit(3);
        });
    } else {
      const result = buildProjectResult(process.cwd(), "dist", {});
      if (!result.ok) process.exit(result.exitCode);
    }
    break;
  }
  case "export": {
    const minify = args.includes("--minify");
    const optimizeAssets = args.includes("--optimize-assets");
    const split = args.includes("--split");
    const incremental = args.includes("--incremental");
    // The async export is used so `--optimize-assets` can generate the
    // responsive image ladder (the image engine runs in a worker).
    exportProjectResultAsync(process.cwd(), "dist", { minify, optimizeAssets, split, incremental })
      .then((result) => {
        if (!result.ok) process.exit(result.exitCode);
      })
      .catch((err: unknown) => {
        process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
        process.exit(3);
      });
    break;
  }
  case "update": {
    // F-76: the signed update channel. The signature is verified before a
    // download starts; `--apply` launches the installer detached.
    const readKey = (value: string): string =>
      fs.existsSync(value) ? fs.readFileSync(value, "utf-8") : value;
    const options: Parameters<typeof updateCommandResult>[0] = {
      manifestUrl: process.env.NOVA_UPDATE_MANIFEST,
      publicKey: process.env.NOVA_UPDATE_PUBLIC_KEY ? readKey(process.env.NOVA_UPDATE_PUBLIC_KEY) : undefined,
      currentVersion: NOVA_VERSION,
      allowUnsigned: process.env.NOVA_UPDATE_ALLOW_UNSIGNED === "1",
    };
    let json = false;
    for (let i = 1; i < args.length; i++) {
      const arg = args[i];
      if (arg === "--manifest" || arg === "--public-key" || arg === "--current-version" || arg === "--platform") {
        const value = args[++i];
        if (value === undefined) {
          process.stderr.write(`Error: '${arg}' needs a value.\n`);
          process.exit(2);
        }
        if (arg === "--manifest") options.manifestUrl = value;
        else if (arg === "--public-key") options.publicKey = readKey(value);
        else if (arg === "--current-version") options.currentVersion = value;
        else options.platform = value;
      } else if (arg === "--apply") {
        options.apply = true;
      } else if (arg === "--json") {
        json = true;
      } else if (arg === "--allow-unsigned") {
        options.allowUnsigned = true;
      } else {
        process.stderr.write(`Error: Unknown option '${arg}' for 'nova update'.\n`);
        process.exit(2);
      }
    }
    updateCommandResult(options)
      .then((result) => {
        if (json) {
          process.stdout.write(
            `${JSON.stringify({ check: result.check, installer: result.installer, installed: result.installed }, null, 2)}\n`
          );
        } else {
          process.stdout.write(
            `${renderUpdateCheck(result.check, { applied: result.installed !== undefined, installer: result.installer })}\n`
          );
        }
        process.exit(result.exitCode);
      })
      .catch((err: unknown) => {
        process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
        process.exit(2);
      });
    break;
  }
  case "serve": {
    // F-10 ISR: serve the static export; `--revalidate <sec>` triggers a
    // background rebuild (through the incremental export cache) when a route
    // file is older than the TTL - the visitor is always served instantly.
    // F-10 v2: '/<pattern>=<sec>' gives a route its own window (glob with *).
    let port = 4173;
    if (args[1] !== undefined && !args[1].startsWith("--")) {
      const parsed = Number(args[1]);
      if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
        process.stderr.write(`Error: Invalid port '${args[1]}'. Expected an integer between 0 and 65535.\n`);
        process.exit(2);
      }
      port = parsed;
    }
    let revalidate: number | undefined;
    let outDir = "dist";
    const revalidateRoutes: Array<{ pattern: string; revalidate: number }> = [];
    const ssrRoutes: string[] = [];
    for (let i = 1; i < args.length; i++) {
      const arg = args[i];
      const takeRevalidate = (raw: string) => {
        // F-10 v2: a bare number sets the site-wide window; "<pattern>=<sec>"
        // gives one route (a prefix or a glob with *) its own window.
        const eq = raw.indexOf("=");
        if (eq > 0) {
          const pattern = raw.slice(0, eq).trim();
          const parsed = Number(raw.slice(eq + 1));
          if (!pattern.startsWith("/") || !Number.isFinite(parsed) || parsed < 0) {
            process.stderr.write(`Error: --revalidate route syntax is '/<pattern>=<seconds>' with seconds >= 0.\n`);
            process.exit(2);
          }
          revalidateRoutes.push({ pattern, revalidate: parsed });
          return;
        }
        const parsed = Number(raw);
        if (!Number.isFinite(parsed) || parsed < 1) {
          process.stderr.write(`Error: --revalidate requires a number of seconds >= 1, or '/<pattern>=<seconds>'.\n`);
          process.exit(2);
        }
        revalidate = parsed;
      };
      if (arg === "--revalidate") {
        takeRevalidate(args[++i] ?? "");
      } else if (arg.startsWith("--revalidate=")) {
        takeRevalidate(arg.slice("--revalidate=".length));
      } else if (arg === "--ssr") {
        // F-11 v3: compute-and-stream routes.
        const pattern = args[++i] ?? "";
        if (!pattern.startsWith("/")) {
          process.stderr.write(`Error: --ssr requires a route pattern that starts with '/' ("/", "/admin/*").\n`);
          process.exit(2);
        }
        ssrRoutes.push(pattern);
      } else if (arg.startsWith("--ssr=")) {
        const pattern = arg.slice("--ssr=".length);
        if (!pattern.startsWith("/")) {
          process.stderr.write(`Error: --ssr requires a route pattern that starts with '/' ("/", "/admin/*").\n`);
          process.exit(2);
        }
        ssrRoutes.push(pattern);
      } else if (arg === "--outdir" || arg.startsWith("--outdir=")) {
        outDir = arg.includes("=") ? arg.slice("--outdir=".length) : args[++i];
      }
    }
    serveProject(process.cwd(), {
      port,
      outDir,
      revalidate,
      revalidateRoutes: revalidateRoutes.length > 0 ? revalidateRoutes : undefined,
      ssrRoutes: ssrRoutes.length > 0 ? ssrRoutes : undefined,
      split: args.includes("--split"),
      minify: args.includes("--minify"),
      optimizeAssets: args.includes("--optimize-assets"),
      incremental: args.includes("--incremental"),
    })
      .then((code) => {
        if (code !== 0) process.exit(code);
      })
      .catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        const isConfig = /nova\.project\.json|manifest|Output directory|dist/i.test(message);
        process.stderr.write(`Error: ${message}\n`);
        process.exit(isConfig ? 2 : 3);
      });
    break;
  }
  case "preview": {
    // `nova preview` turns a branch into a URL (F-63): the branch is exported
    // into .nova/previews/<branch> and served statically with the same
    // security headers as the dev preview. Nothing watched, nothing compiled
    // at request time - what was exported is what is shown.
    let branchArg: string | undefined;
    let portArg: number | undefined;
    let envArg: string | undefined;
    const keep = args.includes("--keep");
    const wantList = args.includes("--list");
    for (let i = 1; i < args.length; i++) {
      const arg = args[i];
      if (arg === "--branch" || arg.startsWith("--branch=")) {
        branchArg = arg.includes("=") ? arg.slice("--branch=".length) : args[++i];
      } else if (arg === "--port" || arg.startsWith("--port=")) {
        const raw = arg.includes("=") ? arg.slice("--port=".length) : args[++i];
        const parsed = Number(raw);
        if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
          process.stderr.write(`Error: Invalid port '${raw}'. Expected an integer between 0 and 65535.\n`);
          process.exit(2);
        }
        portArg = parsed;
      } else if (arg === "--env" || arg.startsWith("--env=")) {
        envArg = arg.includes("=") ? arg.slice("--env=".length) : args[++i];
      }
    }

    if (wantList) {
      const previews = listBranchPreviews(process.cwd());
      process.stdout.write(`${JSON.stringify({ previews }, null, 2)}\n`);
      break;
    }

    const gitInfo = loadGitBranch(process.cwd());
    const branch = branchArg && branchArg.trim() !== "" ? branchArg.trim() : gitInfo.branch;
    const slug = slugifyBranch(branch);
    const relativeDir = branchPreviewDir(branch);
    const outDir = path.join(process.cwd(), relativeDir);
    const hasExport = fs.existsSync(path.join(outDir, "index.html"));
    const skipExport = keep && hasExport;

    (async () => {
      if (!skipExport) {
        const result = await exportProjectResultAsync(
          process.cwd(),
          relativeDir.replace(/\\/g, "/"),
          { minify: false, optimizeAssets: false }
        );
        if (!result.ok) process.exit(result.exitCode);
      }

      // F-64: the environment's flag variables are baked into the preview too,
      // so a branch preview behaves like the deployed environment it mirrors.
      if (envArg) {
        const config = loadDeployConfig(process.cwd());
        const environment = config.environments[envArg];
        if (!environment) {
          process.stderr.write(`Error: Unknown environment '${envArg}' in nova.deploy.toml.\n`);
          process.exit(2);
        }
        for (const problem of config.problems) process.stderr.write(`[WARN] ${problem}\n`);
        if (fs.existsSync(path.join(outDir, "index.html"))) {
          applyEnvironmentConfig(outDir, { ...environment, name: envArg });
        }
      }
      writePreviewMetadata(outDir, {
        branch,
        exportedAt: new Date().toISOString(),
        commit: gitInfo.commit,
      });

      const server = new StaticPreviewServer();
      try {
        const port = await server.start(outDir, portArg ?? 0);
        process.stdout.write(
          `\n  Preview: http://127.0.0.1:${port}/ (branch ${branch}, slug ${slug}${skipExport ? ", reusing the existing export" : ""})\n\n`
        );
      } catch (err) {
        process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
        process.exit(3);
      }

      const shutdown = () => {
        server.close().then(() => process.exit(0));
      };
      process.on("SIGINT", shutdown);
      process.on("SIGTERM", shutdown);
      // The process stays alive for the static server.
      setInterval(() => {}, 1 << 30);
    })().catch((err: unknown) => {
      process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(3);
    });
    break;
  }
  case "dev": {
    let port = 3000;
    if (args[1] !== undefined && !args[1].startsWith("--")) {
      const parsed = Number(args[1]);
      if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
        console.error(`Error: Invalid port '${args[1]}'. Expected an integer between 0 and 65535.`);
        process.exit(2);
      }
      port = parsed;
    }
    // F-64: `nova dev --env staging` serves the pages with the deploy
    // environment's variables injected, so feature flags behave like they
    // would after a deploy.
    let environmentName: string | undefined;
    let replay = false;
    for (let i = 1; i < args.length; i++) {
      const arg = args[i];
      if (arg === "--env") {
        environmentName = args[++i];
      } else if (arg.startsWith("--env=")) {
        environmentName = arg.slice("--env=".length);
      } else if (arg === "--replay") {
        replay = true;
      }
    }
    let envOptions: { environment?: string; vars?: Record<string, string>; replay?: boolean } = {};
    if (environmentName) {
      const config = loadDeployConfig(process.cwd());
      const environment = config.environments[environmentName];
      if (!environment) {
        console.error(`Error: Unknown environment '${environmentName}' in nova.deploy.toml.`);
        process.exit(2);
      }
      envOptions = { environment: environmentName, vars: { ...(environment.vars ?? {}) } };
    }
    if (replay) envOptions.replay = true;
    devProject(process.cwd(), port, envOptions).catch((err: unknown) => {
      // A missing/malformed project is a configuration error (2); anything
      // else is an internal failure (3).
      const message = err instanceof Error ? err.message : String(err);
      const isConfig = /nova\.project\.json|manifest/i.test(message);
      console.error(message);
      process.exit(isConfig ? 2 : 3);
    });
    break;
  }
  case "explain": {
    const result = explainDiagnosticCode(args[1]);
    if (result.exitCode === 0) {
      process.stdout.write(result.output);
    } else {
      process.stderr.write(result.output.endsWith("\n") ? result.output : `${result.output}\n`);
    }
    process.exit(result.exitCode);
    break;
  }
  case "contract": {
    const sub = args[1];
    if (sub === "generate") {
      let out: string | undefined;
      let dryRun = false;
      for (let i = 2; i < args.length; i++) {
        const arg = args[i];
        if (arg === "--out" || arg.startsWith("--out=")) {
          const value: string | undefined = arg.includes("=") ? arg.slice("--out=".length) : args[++i];
          if (value === undefined || value === "") {
            process.stderr.write("Error: --out requires a file path.\n");
            process.exit(2);
          }
          out = value;
        } else if (arg === "--dry-run") {
          dryRun = true;
        } else {
          process.stderr.write(`Error: Unknown option '${arg}' for 'nova contract generate'.\n`);
          process.exit(2);
        }
      }
      const result = contractGenerateResult(process.cwd(), args[2]?.startsWith("--") ? undefined : args[2], {
        ...(out !== undefined ? { out } : {}),
        dryRun,
      });
      if (result.configError !== undefined) {
        process.stderr.write(
          result.configError.endsWith("\n") ? result.configError : `${result.configError}\n`
        );
        process.exit(result.exitCode);
      }
      process.stdout.write(result.output);
      process.exit(result.exitCode);
    }
    if (sub === "check") {
      const result = contractCheckResult(process.cwd());
      if (result.configError !== undefined) {
        process.stderr.write(
          result.configError.endsWith("\n") ? result.configError : `${result.configError}\n`
        );
        process.exit(result.exitCode);
      }
      process.stdout.write(result.output);
      process.exit(result.exitCode);
    }
    process.stderr.write(
      "Error: 'nova contract' needs a subcommand: generate or check. Run 'nova --help' for usage.\n"
    );
    process.exit(2);
    break;
  }
  case "diagnostics":
  case "diagnose": {
    let format = "text";
    let out: string | undefined;
    let quiet = false;
    let verbose = false;
    let strict = false;
    let maxWarnings: number | undefined;

    for (let i = 1; i < args.length; i++) {
      const arg = args[i];
      if (arg === "--format" || arg.startsWith("--format=")) {
        const value: string | undefined = arg.includes("=") ? arg.slice("--format=".length) : args[++i];
        if (value === undefined || value === "") {
          process.stderr.write("Error: --format requires a value: text, json or sarif.\n");
          process.exit(2);
        }
        format = value;
      } else if (arg === "--out" || arg.startsWith("--out=")) {
        const value: string | undefined = arg.includes("=") ? arg.slice("--out=".length) : args[++i];
        if (value === undefined || value === "") {
          process.stderr.write("Error: --out requires a file path.\n");
          process.exit(2);
        }
        out = value;
      } else if (arg === "--quiet" || arg === "-q") {
        quiet = true;
      } else if (arg === "--verbose") {
        verbose = true;
      } else if (arg === "--strict" || arg === "--ci") {
        strict = true;
      } else if (arg === "--max-warnings" || arg.startsWith("--max-warnings=")) {
        const raw: string = arg.includes("=") ? arg.slice("--max-warnings=".length) : args[++i] ?? "";
        const parsed = Number(raw);
        if (raw === "" || !Number.isInteger(parsed) || parsed < 0) {
          process.stderr.write(`Error: Invalid --max-warnings '${raw}'. Expected a non-negative integer.\n`);
          process.exit(2);
        }
        maxWarnings = parsed;
      } else {
        process.stderr.write(`Error: Unknown option '${arg}' for 'nova diagnostics'.\n`);
        process.exit(2);
      }
    }

    const result = diagnosticsProject(process.cwd(), { format, out, quiet, verbose, strict, maxWarnings });

    if (result.configError !== undefined) {
      process.stderr.write(result.configError.endsWith("\n") ? result.configError : `${result.configError}\n`);
      process.exit(result.exitCode);
    }

    if (result.outputPath !== undefined) {
      process.stdout.write(`Diagnostics written to ${result.outputPath}\n`);
    } else {
      process.stdout.write(result.output);
    }

    process.exit(result.exitCode);
    break;
  }
  case "fix": {
    let code: string | undefined;
    let apply = false;
    let json = false;
    let includeReview = false;
    let maxFixes: number | undefined;

    for (let i = 1; i < args.length; i++) {
      const arg = args[i];
      if (arg === "--apply") {
        apply = true;
      } else if (arg === "--json") {
        json = true;
      } else if (arg === "--include-review") {
        includeReview = true;
      } else if (arg === "--code" || arg.startsWith("--code=")) {
        const value: string | undefined = arg.includes("=") ? arg.slice("--code=".length) : args[++i];
        if (value === undefined || value === "") {
          process.stderr.write("Error: --code requires a diagnostic code.\n");
          process.exit(2);
        }
        code = value;
      } else if (arg === "--max-fixes" || arg.startsWith("--max-fixes=")) {
        const raw: string = arg.includes("=") ? arg.slice("--max-fixes=".length) : args[++i] ?? "";
        const parsed = Number(raw);
        if (raw === "" || !Number.isInteger(parsed) || parsed < 1) {
          process.stderr.write(`Error: Invalid --max-fixes '${raw}'. Expected a positive integer.\n`);
          process.exit(2);
        }
        maxFixes = parsed;
      } else {
        process.stderr.write(`Error: Unknown option '${arg}' for 'nova fix'.\n`);
        process.exit(2);
      }
    }

    const result = fixProject(process.cwd(), { code, apply, json, includeReview, maxFixes });

    if (result.configError !== undefined) {
      process.stderr.write(result.configError.endsWith("\n") ? result.configError : `${result.configError}\n`);
      process.exit(result.exitCode);
    }

    process.stdout.write(result.output);
    process.exit(result.exitCode);
    break;
  }
  case "assets": {
    let subcommand: "list" | "import" | "remove" = "list";
    let unused = false;
    let duplicates = false;
    let json = false;
    let force = false;
    let name: string | undefined;
    let subdir: string | undefined;
    const rest = args.slice(1);

    if (rest[0] !== undefined && !rest[0].startsWith("-")) {
      const sub = rest.shift() as string;
      if (sub !== "list" && sub !== "import" && sub !== "remove") {
        process.stderr.write(`Error: Unknown 'nova assets' subcommand '${sub}'. Use list, import or remove.\n`);
        process.exit(2);
      }
      subcommand = sub;
    }

    const positionals: string[] = [];
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === "--unused") {
        unused = true;
      } else if (arg === "--duplicates") {
        duplicates = true;
      } else if (arg === "--json") {
        json = true;
      } else if (arg === "--force") {
        force = true;
      } else if (arg === "--name" || arg.startsWith("--name=")) {
        const value = arg.includes("=") ? arg.slice("--name=".length) : rest[++i];
        if (value === undefined || value === "") {
          process.stderr.write("Error: --name requires a value.\n");
          process.exit(2);
        }
        name = value;
      } else if (arg === "--subdir" || arg.startsWith("--subdir=")) {
        const value = arg.includes("=") ? arg.slice("--subdir=".length) : rest[++i];
        if (value === undefined || value === "") {
          process.stderr.write("Error: --subdir requires a value.\n");
          process.exit(2);
        }
        subdir = value;
      } else if (arg.startsWith("-")) {
        process.stderr.write(`Error: Unknown option '${arg}' for 'nova assets'.\n`);
        process.exit(2);
      } else {
        positionals.push(arg);
      }
    }

    const options = {
      subcommand,
      unused,
      duplicates,
      json,
      force,
      ...(name !== undefined ? { name } : {}),
      ...(subdir !== undefined ? { subdir } : {}),
      ...(subcommand === "remove" ? { path: positionals[0] } : { files: positionals }),
    };

    const result = assetsProject(process.cwd(), options);

    if (result.configError !== undefined) {
      process.stderr.write(result.configError.endsWith("\n") ? result.configError : `${result.configError}\n`);
      process.exit(2);
    }

    process.stdout.write(result.output);
    process.exit(result.exitCode);
    break;
  }
  case "lsp": {
    for (let i = 1; i < args.length; i++) {
      const arg = args[i];
      if (arg !== "--stdio") {
        process.stderr.write(`Error: Unknown option '${arg}' for 'nova lsp'.\n`);
        process.exit(2);
      }
    }
    runLspServer();
    break;
  }
  case "mcp": {
    let projectDir: string | undefined;
    for (let i = 1; i < args.length; i++) {
      const arg = args[i];
      if (arg === "--stdio") continue;
      if (arg === "--project") {
        const value = args[i + 1];
        if (value === undefined) {
          process.stderr.write("Error: '--project' needs a directory.\n");
          process.exit(2);
        }
        projectDir = value;
        i++;
        continue;
      }
      process.stderr.write(`Error: Unknown option '${arg}' for 'nova mcp'.\n`);
      process.exit(2);
    }
    runMcpServer(process.stdin, process.stdout, projectDir !== undefined ? { projectDir } : {});
    break;
  }
  case "lint": {
    let maxWarnings: number | undefined;
    let fix = false;
    let apply = false;
    let code: string | undefined;
    for (let i = 1; i < args.length; i++) {
      const arg = args[i];
      if (arg === "--max-warnings" || arg.startsWith("--max-warnings=")) {
        const raw: string = arg.includes("=") ? arg.slice("--max-warnings=".length) : args[++i] ?? "";
        const parsed = Number(raw);
        if (raw === "" || !Number.isInteger(parsed) || parsed < 0) {
          process.stderr.write(`Error: Invalid --max-warnings '${raw}'. Expected a non-negative integer.\n`);
          process.exit(2);
        }
        maxWarnings = parsed;
      } else if (arg === "--fix") {
        fix = true;
      } else if (arg === "--apply") {
        apply = true;
      } else if (arg === "--code" || arg.startsWith("--code=")) {
        code = arg.includes("=") ? arg.slice("--code=".length) : args[++i] ?? "";
      } else {
        process.stderr.write(`Error: Unknown option '${arg}' for 'nova lint'.\n`);
        process.exit(2);
      }
    }
    const result = lintProjectFiles(process.cwd(), { maxWarnings, fix, apply, code });
    process.stdout.write(`${result.output}\n`);
    process.exit(result.exitCode);
    break;
  }
  case "fmt": {
    let check = false;
    for (let i = 1; i < args.length; i++) {
      const arg = args[i];
      if (arg === "--check") {
        check = true;
      } else {
        process.stderr.write(`Error: Unknown option '${arg}' for 'nova fmt'.\n`);
        process.exit(2);
      }
    }
    const result = formatProjectFiles(process.cwd(), { check });
    process.stdout.write(`${formatResultOutput(result, check)}\n`);
    process.exit(result.exitCode);
    break;
  }
  case "version":
  case "-v":
  case "--version": {
    console.log(`nova v${NOVA_VERSION}`);
    break;
  }
  case "help":
  case "--help":
  case "-h": {
    printHelp();
    break;
  }
  default: {
    if (command === undefined) {
      printHelp();
      break;
    }
    process.stderr.write(`Error: Unknown command '${command}'. Run 'nova --help' for usage.\n`);
    process.exit(2);
    break;
  }
}
