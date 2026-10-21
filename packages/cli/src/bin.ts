#!/usr/bin/env node

/**
 * Nova CLI Entry Point
 */

import * as path from "node:path";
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
  runLspServer,
  NOVA_VERSION,
} from "./index.js";

const args = process.argv.slice(2);
const command = args[0];

function printHelp() {
  console.log(`
Nova CLI - Lightweight Developer Toolchain

Usage:
  nova <command> [arguments]

Commands:
  init <name>       Initialize a new Nova project in a directory
  check             Check current directory project syntax and diagnostics
  doctor            Inspect environment, manifest, permissions, cache, diagnostics
  diagnostics       Print project diagnostics (--format=text|json|sarif)
  explain <code>    Explain a diagnostic code, or --list all codes
  fix               List/apply quick fixes (--apply, --include-review)
  assets            List/import/remove project assets (see Assets options)
  security          Scan for secrets and dependency risks (see Security options)
  add <package>     Install a package into the project (never runs install scripts)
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
  build             Compile .nv component into HTML/CSS (--minify, --optimize-assets)
  export            Export production single-page build (--minify, --optimize-assets)
  dev               Start lightweight local preview server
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

Security options:
  secrets           Scan only the working tree for credentials
  deps              Scan only the dependencies and the lockfile
  --audit           Also run the package manager's dependency audit (network)
  --require-audit   Fail (exit 3) when the dependency audit could not run
  --json            Emit the result as JSON
  --strict, --ci    Fail (exit 1) when any warning is present
  --max-warnings <n>  Fail (exit 1) when warnings exceed n

Deploy options:
  --target <id>     The target: vercel, netlify, cloudflare, github, s3, rsync
  --env <name>      The environment (default "production")
  --prod            Publish to production
  --minify          Minify the exported site
  --optimize-assets Generate the responsive image variants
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
  case "init": {
    const projectName = args[1] || "my-nova-app";
    const result = initProjectResult(process.cwd(), projectName);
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
        `Error: Unknown 'nova media' subcommand '${sub ?? ""}'. Use ladder, hls, dash or sprite.\n`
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

    for (let i = 1; i < args.length; i++) {
      const arg = args[i];
      if (arg === "--dev" || arg === "-D") {
        dev = true;
      } else if (arg === "--json") {
        json = true;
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

    const result = addPackageResult(process.cwd(), { name, spec, dev, json });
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
    if (minify || optimizeAssets) {
      // The image ladder is generated in the image worker, so an optimized
      // build is asynchronous.
      buildProjectResultAsync(process.cwd(), "dist", { minify, optimizeAssets })
        .then((result) => {
          if (!result.ok) process.exit(result.exitCode);
        })
        .catch((err: unknown) => {
          process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
          process.exit(3);
        });
    } else {
      const result = buildProjectResult(process.cwd());
      if (!result.ok) process.exit(result.exitCode);
    }
    break;
  }
  case "export": {
    const minify = args.includes("--minify");
    const optimizeAssets = args.includes("--optimize-assets");
    // The async export is used so `--optimize-assets` can generate the
    // responsive image ladder (the image engine runs in a worker).
    exportProjectResultAsync(process.cwd(), "dist", { minify, optimizeAssets })
      .then((result) => {
        if (!result.ok) process.exit(result.exitCode);
      })
      .catch((err: unknown) => {
        process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
        process.exit(3);
      });
    break;
  }
  case "dev": {
    let port = 3000;
    if (args[1] !== undefined) {
      const parsed = Number(args[1]);
      if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
        console.error(`Error: Invalid port '${args[1]}'. Expected an integer between 0 and 65535.`);
        process.exit(2);
      }
      port = parsed;
    }
    devProject(process.cwd(), port).catch((err: unknown) => {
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
