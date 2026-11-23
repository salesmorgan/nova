/**
 * @nova/cli Core Logic
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { NovaProjectManifest, validateProjectManifest } from "@nova/project-model";
import {
  findDuplicates,
  findUnusedAssets,
  importAsset,
  removeAsset,
  scanAssets,
  analyze3dFile,
  resolveAssetPath,
} from "@nova/assets";
import type { AssetIndex, AssetRecord, RemoveAssetResult, Model3dAnalysis } from "@nova/assets";
import {
  ProjectPipeline,
  DevServer,
  ProdServer,
  assertPathInside,
  atomicWriteFileSync,
  applyFix,
  generateImageLadder,
  generateVideoRenditions,
  generateVideoSprite,
  processMediaToAsset,
  removeBackgroundToAsset,
  renderSsrPage,
  streamSsrResponse,
} from "@nova/web-engine";
import { ensureRembgAdapter } from "@nova/media";
import type { PipelineResult, ApplyFixResult, RemoveBackgroundResult } from "@nova/web-engine";
import {
  compareDiagnostics,
  DIAGNOSTIC_DOCS_REF,
  DiagnosticCodes,
  getDiagnosticCodeInfo,
  listDiagnosticCodes,
  resolveDiagnosticCode,
  loadSuppressions,
  applySuppressions,
} from "@nova/diagnostics";
import type {
  CodeAction,
  Diagnostic,
  DiagnosticCodeInfo,
  Impact,
  NovaDiagnostic,
  Position,
  Range,
  Recovery,
  Severity,
  SourceLocation,
} from "@nova/diagnostics";
import { runSecurityScan } from "./security.js";
import { isTemplateName, templateSource, TEMPLATE_NAMES } from "./templates.js";
export { isTemplateName, templateSource, TEMPLATE_NAMES } from "./templates.js";
export type { TemplateName } from "./templates.js";
import type { SecurityScanResult } from "./security.js";
import {
  DEPLOY_TARGETS,
  applyEnvironmentConfig,
  findDeployTarget,
  loadDeployConfig,
  loadDeployLedger,
  missingArtifactFiles,
  missingDeployTools,
  newReleaseId,
  recordRelease,
  releaseArtifactDir,
  runDeployPlan,
} from "./deploy.js";
import type { DeployCommand, DeployRelease, DeployTargetContext } from "./deploy.js";
import {
  readBuildManifest,
  diffBuildManifests,
} from "@nova/web-engine";
import {
  MANIFEST_FILE,
  ensureProjectPackageJson,
  parsePackageSpec,
  planPackageInstall,
  planPackageRemove,
  packageResolutionDiagnostic,
  readManifest,
  readProjectDependencies,
  readProjectPackages,
  runPackageCommand,
  writeManifest,
} from "./packages.js";
import type { ProjectPackage } from "./packages.js";
import {
  CAPABILITY_INSTALL_SCRIPT,
  PERMISSION_CONFIG_FILE,
  grantsFor,
  isGranted,
  loadPermissions,
  readDeclaredCapabilities,
  readInstallScripts,
  runPackageScript,
} from "./permissions.js";

export function initProjectResult(
  projectDir: string,
  projectName: string,
  options: { template?: string } = {}
): CommandResult {
  const template = options.template ?? "classic";
  if (!isTemplateName(template)) {
    console.error(
      `Error: Unknown template '${template}'. Available: ${TEMPLATE_NAMES.join(", ")}.`
    );
    return { exitCode: 2, ok: false };
  }
  try {
    const targetPath = assertPathInside(projectDir, projectName, "Project name");

    if (fs.existsSync(targetPath)) {
      console.error(`Error: Directory '${projectName}' already exists.`);
      return { exitCode: 2, ok: false };
    }

    fs.mkdirSync(path.join(targetPath, "src"), { recursive: true });

    const manifest: NovaProjectManifest = {
      name: projectName,
      version: "0.1.0",
      schemaVersion: 1,
      entry: "src/index.nv",
      settings: {
        mediaOptimization: true,
        theme: "system",
      },
    };

    atomicWriteFileSync(
      path.join(targetPath, "nova.project.json"),
      JSON.stringify(manifest, null, 2)
    );

    const sampleComponent = templateSource(template)!;

    atomicWriteFileSync(path.join(targetPath, "src", "index.nv"), sampleComponent);

    console.log(`\n  Nova project '${projectName}' initialized successfully!`);
    console.log(`  Template: ${template}`);
    console.log(`  Structure created:`);
    console.log(`    ${projectName}/`);
    console.log(`      nova.project.json`);
    console.log(`      src/index.nv\n`);
    return { exitCode: 0, ok: true };
  } catch (err) {
    // A path that escapes the project root is an invocation error (2); any
    // other failure is internal (3).
    const message = String(err);
    const isInvocation = /escapes|outside|invalid/i.test(message);
    console.error(`Initialization failure: ${message}`);
    return { exitCode: isInvocation ? 2 : 3, ok: false };
  }
}

export function initProject(projectDir: string, projectName: string): boolean {
  return initProjectResult(projectDir, projectName).exitCode === 0;
}

export interface CheckOptions {
  strict?: boolean;
  maxWarnings?: number;
  quiet?: boolean;
}

export interface CheckResult {
  exitCode: number;
  output: string;
  errors: number;
  warnings: number;
  findings: number;
}

/**
 * Validate a project without writing files, returning the design §10 exit code
 * (`0` clean, `1` policy violation, `3` internal failure) plus rendered output.
 */
export function checkProjectResult(projectDir: string, options: CheckOptions = {}): CheckResult {
  let result: PipelineResult;
  try {
    result = ProjectPipeline.check(projectDir);
  } catch (err) {
    // An unexpected platform failure (SYS-9999).
    return {
      exitCode: 3,
      output: `Check failed: ${String(err)}\n   [ERROR] ${DiagnosticCodes.SYS_UNKNOWN_ERROR}: ${String(err)}\n`,
      errors: 0,
      warnings: 0,
      findings: 0,
    };
  }

  const counts = countDiagnostics(result.diagnostics);

  // A missing or invalid project manifest is a *configuration* error, not a
  // project finding: the documented exit policy says 2 for that (design §10).
  if (!result.manifest) {
    const detail = result.diagnostics[0]
      ? `${result.diagnostics[0].code}: ${result.diagnostics[0].message}`
      : "nova.project.json is missing or invalid";
    return {
      exitCode: 2,
      output: `\n Configuration error: ${detail}\n`,
      errors: counts.errors,
      warnings: counts.warnings,
      findings: counts.total,
    };
  }

  // Apply the project's `nova.toml` suppressions (GAP-DIAG-06).
  const suppressionConfig = loadSuppressions(projectDir);
  const suppressionResult = applySuppressions(result.diagnostics, suppressionConfig, {
    catalogCodes: new Set(listDiagnosticCodes().map((info) => info.code)),
  });
  const suppressedDiagnostics = suppressionResult.diagnostics;
  const effectiveCounts = countDiagnostics(suppressedDiagnostics);

  const exitCode = computeExitCode(effectiveCounts, {
    strict: options.strict,
    maxWarnings: options.maxWarnings,
  });
  const healthy = exitCode === 0;

  const lines: string[] = ["", ` Checking project '${result.manifest?.name || path.basename(projectDir)}'...`];
  lines.push(` Entry: ${result.manifest?.entry || "none"}`);
  lines.push(` Files scanned: ${result.scannedFiles.length}`);
  lines.push(` Tokens parsed: ${result.totalTokens}`);
  lines.push(` Root element tag: <${result.entryRoot?.tag || "none"}>`);
  if (suppressedDiagnostics.length === 0) {
    lines.push(` Diagnostics: 0 errors, 0 findings. Project is clean!`, "");
  } else {
    lines.push(
      ` Diagnostics: ${effectiveCounts.errors} error(s), ${effectiveCounts.warnings} warning(s), ${suppressedDiagnostics.length} finding(s):`
    );
    const shown = options.quiet
      ? suppressedDiagnostics.filter((d) => d.severity === "error")
      : suppressedDiagnostics;
    for (const d of shown) {
      lines.push(`   [${d.severity.toUpperCase()}] ${d.code}: ${d.message}`);
    }
    lines.push("");
  }
  if (suppressionResult.silenced.length > 0) {
    lines.push(` Suppressed by nova.toml: ${[...new Set(suppressionResult.silenced)].join(", ")}`);
  }
  if (suppressionResult.expired.length > 0) {
    lines.push(` Expired suppressions (diagnostic reported again): ${[...new Set(suppressionResult.expired)].join(", ")}`);
  }
  if (suppressionResult.rejected.length > 0) {
    lines.push(` Not suppressible (kept): ${[...new Set(suppressionResult.rejected)].join(", ")}`);
  }
  if (suppressionConfig.unknownCodes.length > 0) {
    lines.push(` Unknown code(s) in nova.toml: ${[...new Set(suppressionConfig.unknownCodes)].join(", ")}`);
  }
  if (suppressionConfig.problems.length > 0) {
    for (const problem of suppressionConfig.problems) {
      lines.push(` nova.toml: ${problem}`);
    }
  }

  return {
    exitCode,
    output: lines.join("\n"),
    errors: effectiveCounts.errors,
    warnings: effectiveCounts.warnings,
    findings: effectiveCounts.total,
  };
}

export function checkProject(projectDir: string): boolean {
  const result = checkProjectResult(projectDir);
  process.stdout.write(result.output);
  return result.exitCode === 0;
}

export interface ProjectWatcher {
  stop: () => void;
  lastResult: CheckResult;
  /** Resolves once the watcher finished its initial scan and is really watching. */
  ready: Promise<void>;
}

export interface WatchProjectOptions {
  /** How long to wait after the last change before re-checking. Defaults to 200 ms. */
  debounceMs?: number;
}

/** The files that can change the result of a project check. */
const WATCHED_PROJECT_FILES = ["nova.project.json", "nova.toml"];

/**
 * Re-run `checkProjectResult` whenever a source file, the manifest, the
 * suppression config or an asset changes (debounced).
 *
 * The watcher is built on chokidar, so it descends into the project on every
 * platform. The previous `fs.watch(..., { recursive: true })` silently did
 * nothing on Linux, and on Windows it reported every file of `node_modules` -
 * one install was enough to trigger a re-check storm.
 */
export function watchProject(
  projectDir: string,
  options: CheckOptions = {},
  onResult?: (result: CheckResult) => void,
  watchOptions: WatchProjectOptions = {}
): ProjectWatcher {
  const chokidar = require("chokidar") as typeof import("chokidar");
  const debounceMs = watchOptions.debounceMs ?? 200;

  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let watcher: { close: () => void } | undefined;
  let markReady: () => void = () => {};
  const ready = new Promise<void>((resolve) => {
    markReady = resolve;
  });
  const state: ProjectWatcher = {
    lastResult: { exitCode: 0, output: "", errors: 0, warnings: 0, findings: 0 },
    ready,
    stop: () => {
      if (stopped) return;
      stopped = true;
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      if (watcher) {
        try {
          watcher.close();
        } catch {}
        watcher = undefined;
      }
      markReady();
    },
  };

  const run = () => {
    if (stopped) return;
    state.lastResult = checkProjectResult(projectDir, options);
    if (onResult) onResult(state.lastResult);
  };

  const debouncedRun = () => {
    if (stopped) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(run, debounceMs);
  };

  run();

  const root = path.resolve(projectDir);
  // Globs must use POSIX separators: chokidar matches them with micromatch,
  // which does not understand Windows backslashes.
  const toPosix = (value: string) => value.split(path.sep).join("/");

  /** Only these changes can change the result of a check. */
  const isRelevant = (candidate: string): boolean => {
    const rel = toPosix(path.relative(root, candidate));
    if (!rel || rel.startsWith("..")) return false;
    if (WATCHED_PROJECT_FILES.includes(rel)) return true;
    if (rel.endsWith(".nv")) return true;
    if (rel.startsWith("assets/")) return true;
    return false;
  };

  try {
    // The project root is watched as a single target: chokidar emits its
    // `ready` event once per target, so several targets would report being
    // ready before all of them are armed - and a change made in that window
    // is missed.
    const chokidarWatcher = chokidar.watch(root, {
      ignoreInitial: true,
      persistent: true,
      // Wait until the file stopped changing, so a half-written source is
      // never checked.
      awaitWriteFinish: { stabilityThreshold: 60, pollInterval: 10 },
      // The native watcher is used (chokidar falls back to polling when it is
      // unavailable): a CLI can watch for hours, and polling every watched
      // file costs far more CPU than the OS events do.
      atomic: true,
      ignored: (candidate: string) => {
        const rel = toPosix(path.relative(root, candidate));
        if (rel.startsWith("..")) return true;
        // Never descend into the heavy folders: they change on every install
        // and would trigger a re-check for nothing.
        if (
          rel.split("/").some(
            (part) =>
              part === "node_modules" ||
              part === ".git" ||
              part === ".nova" ||
              part === "dist" ||
              part === "build" ||
              part === "coverage"
          )
        ) {
          return true;
        }
        return false;
      },
    });

    const onChange = (candidate: string) => {
      if (!isRelevant(candidate)) return;
      debouncedRun();
    };
    chokidarWatcher.on("add", onChange);
    chokidarWatcher.on("change", onChange);
    chokidarWatcher.on("unlink", onChange);
    chokidarWatcher.on("addDir", onChange);
    chokidarWatcher.on("unlinkDir", onChange);
    chokidarWatcher.on("error", () => {
      // A watcher error must not take the CLI down; the last result stands.
    });
    chokidarWatcher.on("ready", () => markReady());

    watcher = chokidarWatcher;
  } catch {
    // Watching is best effort: the initial result stands.
    markReady();
  }

  return state;
}

export interface DoctorCheck {
  id: string;
  label: string;
  status: "ok" | "warn" | "fail" | "info";
  detail: string;
  hint?: string;
}

export interface DoctorResult {
  exitCode: number;
  ok: boolean;
  checks: DoctorCheck[];
  output: string;
}

const MIN_NODE_MAJOR = 18;

function renderDoctorText(checks: DoctorCheck[], ok: boolean, projectDir: string): string {
  const lines: string[] = ["", "Nova doctor", "", `  Project: ${projectDir}`, ""];
  for (const check of checks) {
    lines.push(`  [${check.status.padEnd(4)}] ${check.label}: ${check.detail}`);
    if (check.hint) lines.push(`           → ${check.hint}`);
  }
  lines.push("");
  const fails = checks.filter((c) => c.status === "fail").length;
  const warns = checks.filter((c) => c.status === "warn").length;
  if (ok) {
    lines.push(`  All environment checks passed${warns > 0 ? ` (${warns} warning(s))` : ""}.`);
  } else {
    lines.push(`  ${fails} check(s) failed${warns > 0 ? `, ${warns} warning(s)` : ""}.`);
  }
  lines.push("");
  return lines.join("\n");
}

function renderDoctorJson(checks: DoctorCheck[], ok: boolean): string {
  return JSON.stringify({ schemaVersion: 1, ok, checks }, null, 2) + "\n";
}

/**
 * Inspect the environment, project manifest, filesystem permissions, cache
 * directory and diagnostics. Exit `0` when no environment check fails, `1`
 * when a problem is found (matches the design §10 CI contract).
 */
export function doctorProject(projectDir: string, options: { json?: boolean } = {}): DoctorResult {
  const checks: DoctorCheck[] = [];

  const major = Number(process.version.replace(/^v/, "").split(".")[0]);
  const nodeOk = Number.isFinite(major) && major >= MIN_NODE_MAJOR;
  checks.push({
    id: "node-version",
    label: "Nova engine",
    status: nodeOk ? "ok" : "fail",
    detail: `${process.version} (requires >= v${MIN_NODE_MAJOR})`,
    ...(nodeOk
      ? {}
      : { hint: `Update the Nova engine (its JavaScript core) to major version ${MIN_NODE_MAJOR} or newer.` }),
  });

  let cwdOk = true;
  let cwdDetail = `${projectDir} is readable and writable`;
  try {
    fs.accessSync(projectDir, fs.constants.R_OK | fs.constants.W_OK);
  } catch (err) {
    cwdOk = false;
    cwdDetail = `not readable/writable: ${String(err)}`;
  }
  checks.push({
    id: "project-permissions",
    label: "Project directory",
    status: cwdOk ? "ok" : "fail",
    detail: cwdDetail,
  });

  const manifestPath = path.join(projectDir, "nova.project.json");
  let manifestEntry: string | undefined;
  if (!fs.existsSync(manifestPath)) {
    checks.push({
      id: "manifest",
      label: "Project manifest",
      status: "fail",
      detail: "nova.project.json not found",
      hint: "Run 'nova init <name>' to scaffold a project.",
    });
  } else {
    let raw: unknown;
    let parseError: string | undefined;
    try {
      raw = JSON.parse(fs.readFileSync(manifestPath, "utf-8"));
    } catch (err) {
      parseError = String(err);
    }
    if (parseError !== undefined) {
      checks.push({
        id: "manifest",
        label: "Project manifest",
        status: "fail",
        detail: `malformed JSON (${parseError})`,
      });
    } else {
      const validation = validateProjectManifest(raw);
      if (!validation.valid || !validation.manifest) {
        const first = validation.diagnostics[0];
        checks.push({
          id: "manifest",
          label: "Project manifest",
          status: "fail",
          detail: `invalid (${validation.diagnostics.length} issue(s))${first ? `: ${first.code} ${first.message}` : ""}`,
        });
      } else {
        manifestEntry = validation.manifest.entry;
        checks.push({
          id: "manifest",
          label: "Project manifest",
          status: "ok",
          detail: `valid — '${validation.manifest.name}' (entry: ${validation.manifest.entry})`,
        });
      }
    }
  }

  if (manifestEntry !== undefined) {
    const entryPath = path.join(projectDir, manifestEntry);
    if (!fs.existsSync(entryPath)) {
      checks.push({ id: "entry-file", label: "Entry file", status: "fail", detail: `${manifestEntry} not found` });
    } else {
      try {
        fs.accessSync(entryPath, fs.constants.R_OK);
        checks.push({ id: "entry-file", label: "Entry file", status: "ok", detail: `${manifestEntry} is readable` });
      } catch (err) {
        checks.push({
          id: "entry-file",
          label: "Entry file",
          status: "fail",
          detail: `${manifestEntry} not readable: ${String(err)}`,
        });
      }
    }
  }

  const novaDir = path.join(projectDir, ".nova");
  if (!fs.existsSync(novaDir)) {
    checks.push({
      id: "cache-dir",
      label: "Cache/journal directory",
      status: "info",
      detail: ".nova/ not present yet (created on first write)",
    });
  } else {
    try {
      fs.accessSync(novaDir, fs.constants.R_OK | fs.constants.W_OK);
      checks.push({
        id: "cache-dir",
        label: "Cache/journal directory",
        status: "ok",
        detail: ".nova/ is readable and writable",
      });
    } catch (err) {
      checks.push({
        id: "cache-dir",
        label: "Cache/journal directory",
        status: "fail",
        detail: `.nova/ not writable: ${String(err)}`,
      });
    }
  }

  let projectHasErrors = false;
  try {
    const pipeline = ProjectPipeline.check(projectDir);
    const counts = countDiagnostics(pipeline.diagnostics);
    projectHasErrors = counts.errors > 0;
    checks.push({
      id: "diagnostics",
      label: "Project diagnostics",
      // Blocking project errors are a problem, not a warning: `nova check`
      // exits 1 for the same project.
      status: counts.errors > 0 ? "fail" : "ok",
      detail: `${counts.errors} error(s), ${counts.warnings} warning(s), ${counts.total} finding(s)`,
    });
  } catch (err) {
    checks.push({
      id: "diagnostics",
      label: "Project diagnostics",
      status: "warn",
      detail: `could not run diagnostics: ${String(err)}`,
    });
  }

  const ok = !checks.some((c) => c.status === "fail");
  const output = options.json === true ? renderDoctorJson(checks, ok) : renderDoctorText(checks, ok, projectDir);
  return { exitCode: ok ? 0 : 1, ok, checks, output };
}

export interface CommandResult {
  /** Documented exit code: 0 ok, 1 project findings, 2 configuration error, 3 internal failure. */
  exitCode: number;
  ok: boolean;
  /** F-10: true when the artifact replayed from the incremental ISR record. */
  cached?: boolean;
  /**
   * F-10 v3: per-route fragment inputs with the reuse flags, from the async
   * incremental export (undefined everywhere else).
   */
  routeFragmentInputs?: Record<string, { key: string; html: string; reused: boolean }>;
  /** F-08/F-10: non-fatal export warnings (stale files pruned, cache reused). */
  warnings?: string[];
}

/**
 * Build the project. `exitCode` follows the documented policy: 1 when the
 * project has blocking diagnostics, 3 for an internal failure (e.g. the output
 * directory cannot be written).
 */export interface SecurityCommandOptions {
  /** Only scan for secrets. */
  secrets?: boolean;
  /** Only scan the dependencies. */
  dependencies?: boolean;
  /** Also run the package manager's audit (needs the network). */
  audit?: boolean;
  /**
   * Fail when the dependency audit could not run. CI uses this: a gate that
   * did not run must not look like a gate that passed.
   */
  requireAudit?: boolean;
  /** Emit the result as JSON. */
  json?: boolean;
  /** Fail (exit 1) when a warning is present. */
  strict?: boolean;
  /** Fail (exit 1) when the warnings exceed this number. */
  maxWarnings?: number;
}

export interface SecurityCommandResult extends CommandResult {
  output: string;
  findings: Diagnostic[];
}

/**
 * Scan the working tree for secrets and for dependency risks (GAP-SEC-03).
 *
 * `exitCode` follows the documented policy: 1 when a finding is reported, 2
 * for a configuration error, 3 for an internal failure. The scan never prints
 * a secret - only the rule, the file, the line and a fingerprint.
 */
export function securityProjectResult(
  projectDir: string,
  options: SecurityCommandOptions = {}
): SecurityCommandResult {
  let scan: SecurityScanResult;
  try {
    scan = runSecurityScan(projectDir, {
      secrets: options.secrets,
      dependencies: options.dependencies,
      audit: options.audit,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      exitCode: 3,
      ok: false,
      output: `\n Security scan failed: ${message}\n`,
      findings: [],
    };
  }

  const counts = countDiagnostics(scan.findings);
  let exitCode = computeExitCode(counts, {
    strict: options.strict,
    maxWarnings: options.maxWarnings,
  });

  if (options.requireAudit === true && scan.auditSkipped !== undefined) {
    // The gate did not run: that is not the same as the gate passing.
    return {
      exitCode: 3,
      ok: false,
      output: `\n The dependency audit did not run: ${scan.auditSkipped}\n`,
      findings: scan.findings,
    };
  }

  if (options.json === true) {
    const output = JSON.stringify(
      {
        success: exitCode === 0,
        scannedFiles: scan.scannedFiles,
        counts: {
          errors: counts.errors,
          warnings: counts.warnings,
          total: counts.total,
        },
        findings: scan.findings.map((finding) => ({
          code: finding.code,
          severity: finding.severity,
          title: finding.title,
          message: finding.message,
          file: finding.primary?.uri,
          fingerprint: finding.fingerprint,
        })),
        suppressed: scan.suppressed,
        rejected: scan.rejected,
        expired: scan.expired,
        problems: scan.problems,
        auditSkipped: scan.auditSkipped,
      },
      null,
      2
    );
    return { exitCode, ok: exitCode === 0, output, findings: scan.findings };
  }

  const lines: string[] = ["", ` Scanning '${path.basename(path.resolve(projectDir))}' for secrets and dependency risks...`];
  lines.push(` Files scanned: ${scan.scannedFiles}`);
  if (scan.findings.length === 0) {
    lines.push(` Findings: 0 errors, 0 findings. Nothing to report.`, "");
  } else {
    lines.push(
      ` Findings: ${counts.errors} error(s), ${counts.warnings} warning(s), ${scan.findings.length} total:`
    );
    for (const finding of scan.findings) {
      lines.push(`   [${finding.severity.toUpperCase()}] ${finding.code}: ${finding.message}`);
    }
    lines.push("");
  }
  if (scan.suppressed.length > 0) {
    lines.push(` Accepted in nova.toml (with a reason): ${scan.suppressed.join(", ")}`);
  }
  if (scan.rejected.length > 0) {
    lines.push(` Not accepted (kept): ${scan.rejected.join(", ")}`);
  }
  if (scan.expired.length > 0) {
    lines.push(` Expired acceptances (reported again): ${scan.expired.join(", ")}`);
  }
  if (scan.problems.length > 0) {
    for (const problem of scan.problems) {
      lines.push(` ${problem}`);
    }
  }
  if (scan.auditSkipped) {
    lines.push(` Dependency audit skipped: ${scan.auditSkipped}`);
  }

  return { exitCode, ok: exitCode === 0, output: lines.join("\n"), findings: scan.findings };
}

/**
 * Build the project. `exitCode` follows the documented policy: 1 when the
 * project has blocking diagnostics, 3 for an internal failure (e.g. the output
 * directory cannot be written).
 */
export function buildProjectResult(
  projectDir: string,
  outDir = "dist",
  options: { split?: boolean } = {}
): CommandResult {
  try {
    const result = ProjectPipeline.build(projectDir, outDir, options);
    if (!result.success) {
      console.error(`Build aborted: Project has blocking syntax/diagnostic errors.`);
      // The build could not start because the sources have errors (BUILD-5001).
      console.error(`   [ERROR] ${DiagnosticCodes.BUILD_SOURCE_ERROR}: the sources have blocking errors.`);
      for (const diagnostic of result.diagnostics.filter((d) => d.severity === "error")) {
        console.error(`   [ERROR] ${diagnostic.code}: ${diagnostic.message}`);
      }
      return { exitCode: 1, ok: false };
    }

    const flags: string[] = [];
    if (options.split) {
      const routes = Object.keys(result.routeFragments ?? {}).length;
      flags.push(`split into ${routes} route chunk(s)`);
    }
    const flagStr = flags.length > 0 ? ` (${flags.join(", ")})` : "";

    console.log(`\n  Build complete! Output emitted to '${outDir}/index.html'${flagStr}\n`);
    return { exitCode: 0, ok: true };
  } catch (err) {
    // The build failed for a platform reason (BUILD-5003), not a source problem.
    console.error(`Build failed: ${String(err)}`);
    console.error(`   [ERROR] ${DiagnosticCodes.BUILD_OUTPUT_FAILED}: ${String(err)}`);
    return { exitCode: 3, ok: false };
  }
}

export function buildProject(projectDir: string, outDir = "dist"): boolean {
  return buildProjectResult(projectDir, outDir).exitCode === 0;
}

/**
 * Build the project with the production options (`--minify`, `--optimize-assets`).
 *
 * The asset ladder is generated by the image worker, so the optimized build is
 * asynchronous. `exitCode` follows the documented policy: 1 when the project
 * has blocking diagnostics, 3 for an internal failure.
 */
export async function buildProjectResultAsync(
  projectDir: string,
  outDir = "dist",
  options: { minify?: boolean; optimizeAssets?: boolean; split?: boolean } = {}
): Promise<CommandResult> {
  try {
    const result = await ProjectPipeline.buildAsync(projectDir, outDir, options);
    if (!result.success) {
      console.error(`Build aborted: Project has blocking syntax/diagnostic errors.`);
      console.error(`   [ERROR] ${DiagnosticCodes.BUILD_SOURCE_ERROR}: the sources have blocking errors.`);
      for (const diagnostic of result.diagnostics.filter((d) => d.severity === "error")) {
        console.error(`   [ERROR] ${diagnostic.code}: ${diagnostic.message}`);
      }
      return { exitCode: 1, ok: false };
    }

    // A non-fatal problem (e.g. a skipped image ladder) must not look like a
    // fully successful optimization.
    for (const warning of result.warnings ?? []) {
      console.error(`   [WARN] ${warning}`);
    }

    const flags: string[] = [];
    if (options.minify) flags.push("minified");
    if (options.optimizeAssets) flags.push("optimized assets");
    if (options.split) {
      const routes = Object.keys(result.routeFragments ?? {}).length;
      flags.push(`split into ${routes} route chunk(s)`);
    }
    const flagStr = flags.length > 0 ? ` (${flags.join(", ")})` : "";

    console.log(`\n  Build complete! Output emitted to '${outDir}/index.html'${flagStr}\n`);
    return { exitCode: 0, ok: true };
  } catch (err) {
    console.error(`Build failed: ${String(err)}`);
    console.error(`   [ERROR] ${DiagnosticCodes.BUILD_OUTPUT_FAILED}: ${String(err)}`);
    return { exitCode: 3, ok: false };
  }
}

/**
 * Export the project. `exitCode` follows the documented policy: 1 when the
 * project has blocking diagnostics, 3 for an internal failure.
 */
export function exportProjectResult(
  projectDir: string,
  outDir = "dist",
  options: { minify?: boolean; optimizeAssets?: boolean; split?: boolean } = {}
): CommandResult {
  try {
    const result = ProjectPipeline.export(projectDir, outDir, options);
    if (!result.success) {
      console.error(`Export aborted: Project has blocking syntax/diagnostic errors.`);
      return { exitCode: 1, ok: false };
    }

    const flags: string[] = [];
    if (options.minify) flags.push("minified");
    if (options.optimizeAssets) flags.push("optimized assets");
    if (options.split) {
      const routes = Object.keys(result.routeFragments ?? {}).length;
      flags.push(`split into ${routes} route chunk(s)`);
    }
    const flagStr = flags.length > 0 ? ` (${flags.join(", ")})` : "";

    console.log(`\n  Export complete! Production build emitted to '${outDir}/index.html'${flagStr}\n`);
    return { exitCode: 0, ok: true };
  } catch (err) {
    console.error(`Export failed: ${String(err)}`);
    // The export failed for a platform reason (BUILD-5003).
    console.error(`   [ERROR] ${DiagnosticCodes.BUILD_OUTPUT_FAILED}: ${String(err)}`);
    return { exitCode: 3, ok: false };
  }
}

/**
 * Export the project. `exitCode` follows the documented policy: 1 when the
 * project has blocking diagnostics, 3 for an internal failure.
 *
 * The async variant is used by the CLI so `--optimize-assets` can generate the
 * responsive image ladder (the image engine is a worker, so it is async).
 */
export async function exportProjectResultAsync(
  projectDir: string,
  outDir = "dist",
  options: { minify?: boolean; optimizeAssets?: boolean; split?: boolean; incremental?: boolean } = {}
): Promise<CommandResult> {
  try {
    const result = await ProjectPipeline.exportAsync(projectDir, outDir, options);
    if (!result.success) {
      console.error(`Export aborted: Project has blocking syntax/diagnostic errors.`);
      return { exitCode: 1, ok: false };
    }

    // A non-fatal problem (e.g. a skipped image ladder) must not look like a
    // fully successful optimization.
    for (const warning of result.warnings ?? []) {
      console.error(`   [WARN] ${warning}`);
    }
    if (result.cached === true) {
      console.error(`   [ISR] ${outDir} replayed from the incremental cache.`);
    } else if (result.routeFragmentInputs) {
      // F-10 v3: how much of the route work the previous one-record reuse
      // already covered.
      const entries = Object.entries(result.routeFragmentInputs);
      const reused = entries.filter(([, v]) => v.reused).length;
      if (reused > 0) {
        console.error(`   [ISR] ${reused}/${entries.length} route fragments reused without a render.`);
      }
    }
    const flags: string[] = [];
    if (options.minify) flags.push("minified");
    if (options.optimizeAssets) flags.push("optimized assets");
    if (options.split) {
      const routes = Object.keys(result.routeFragments ?? {}).length;
      flags.push(`split into ${routes} route chunk(s)`);
    }
    const flagStr = flags.length > 0 ? ` (${flags.join(", ")})` : "";

    console.log(`\n  Export complete! Production build emitted to '${outDir}/index.html'${flagStr}\n`);
    return {
      exitCode: 0,
      ok: true,
      cached: result.cached,
      routeFragmentInputs: result.routeFragmentInputs,
      warnings: result.warnings,
    };
  } catch (err) {
    console.error(`Export failed: ${String(err)}`);
    // The export failed for a platform reason (BUILD-5003).
    console.error(`   [ERROR] ${DiagnosticCodes.BUILD_OUTPUT_FAILED}: ${String(err)}`);
    return { exitCode: 3, ok: false };
  }
}

export function exportProject(
  projectDir: string,
  outDir = "dist",
  options: { minify?: boolean; optimizeAssets?: boolean } = {}
): boolean {
  return exportProjectResult(projectDir, outDir, options).exitCode === 0;
}

export interface ServeCommandOptions {
  port?: number;
  /** The exported directory (default "dist"). */
  outDir?: string;
  /** Rebuild a route when it is older than this many seconds (F-10 ISR). */
  revalidate?: number;
  /** Per-route revalidation windows (F-10 v2): prefix or glob patterns. */
  revalidateRoutes?: Array<{ pattern: string; revalidate: number }>;
  /** F-11 v3: routes computed at request time and streamed (glob patterns allowed). */
  ssrRoutes?: string[];
  split?: boolean;
  minify?: boolean;
  optimizeAssets?: boolean;
  incremental?: boolean;
}

/**
 * F-10: serve a static export in production mode. With `revalidate`, a route
 * cached longer than the TTL is answered immediately and rebuilt once in the
 * background through `exportProjectResultAsync` (stale-while-revalidate, the
 * incremental cache makes the rebuild cheap).
 */
export async function serveProject(
  projectDir: string,
  options: ServeCommandOptions = {}
): Promise<number> {
  const outDir = options.outDir ?? "dist";
  if (!fs.existsSync(path.join(projectDir, outDir, "index.html"))) {
    console.log(`  No export found in '${outDir}'. Building...`);
    const result = await exportProjectResultAsync(projectDir, outDir, {
      minify: options.minify === true,
      optimizeAssets: options.optimizeAssets === true,
      split: options.split === true,
      incremental: options.incremental === true,
    });
    if (result.exitCode !== 0) {
      console.error(`Error: The export failed; nothing to serve from '${outDir}'.`);
      return 1;
    }
  }
  // F-11 v3/v4: SSR renders are computed per request; the ProdServer itself
  // coalesces concurrent requests for the same path, so the hook stays
  // stateless here. v4: every rule also carries a streaming render - the
  // shell is emitted first and route fragments flow in completion order.
  const ssrRoutes = (options.ssrRoutes ?? [])
    .filter((pattern) => typeof pattern === "string" && pattern.length > 0)
    .map((pattern) => ({
      pattern,
      render: (urlPath: string) => renderSsrPage(projectDir, urlPath),
      stream: (urlPath: string) => streamSsrResponse(projectDir, urlPath),
    }));
  const server = new ProdServer(path.join(projectDir, outDir), {
    revalidate: options.revalidate ?? 0,
    routes: options.revalidateRoutes,
    ssrRoutes: ssrRoutes.length > 0 ? ssrRoutes : undefined,
    onStale: () => {
      void exportProjectResultAsync(projectDir, outDir, {
        minify: options.minify === true,
        optimizeAssets: options.optimizeAssets === true,
        split: options.split === true,
        incremental: options.incremental !== false,
      });
    },
  });
  const port = options.port ?? 4173;
  const actual = await server.start(port, "127.0.0.1");
  const revalidateNote = options.revalidate
    ? `, revalidate ${options.revalidate}s`
    : options.revalidateRoutes && options.revalidateRoutes.length > 0
      ? `, revalidate ${options.revalidateRoutes.length} route pattern(s)`
      : "";
  const ssrNote =
    ssrRoutes.length > 0 ? `, SSR on ${ssrRoutes.map((r) => r.pattern).join(", ")}` : "";
  console.log(`\n  Serving production build from '${outDir}' at http://127.0.0.1:${actual}${revalidateNote}${ssrNote}`);
  console.log(`  Press Ctrl+C to stop.\n`);
  return 0;
}

export interface AssetsCommandOptions {
  /** `list` (default), `import`, or `remove`. */
  subcommand?: "list" | "import" | "remove";
  /** list: only show unused assets. */
  unused?: boolean;
  /** list: group/report duplicate assets. */
  duplicates?: boolean;
  /** Emit machine-readable JSON. */
  json?: boolean;
  /** import: source file paths (absolute or relative to cwd). */
  files?: string[];
  /** import: override the stored file name (single file only). */
  name?: string;
  /** import: subdirectory under the assets directory. */
  subdir?: string;
  /** remove: project-relative asset path. */
  path?: string;
  /** remove: delete even when referenced. */
  force?: boolean;
}

export interface AssetsCommandResult {
  exitCode: number;
  output: string;
  configError?: string;
}

function assetSizeLabel(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${bytes} B`;
}

function renderAssetsText(index: AssetIndex, unused: AssetRecord[], duplicates: AssetRecord[][], only: boolean): string {
  const rows = only ? unused : index.assets;
  const lines: string[] = [
    "",
    "Nova assets",
    "",
    `  Project: ${index.root}`,
    `  Assets:  ${index.assets.length} (${unused.length} unused)`,
    "",
  ];
  if (rows.length === 0) {
    lines.push(only ? "  No unused assets." : "  No assets found.");
    lines.push("");
    return lines.join("\n");
  }
  const dupPaths = new Set(duplicates.flat().map((a) => a.path));
  for (const asset of rows) {
    const flags = [asset.used ? "used" : "unused"];
    if (dupPaths.has(asset.path)) flags.push("duplicate");
    lines.push(
      `  ${asset.kind.padEnd(5)} ${asset.path}  (${assetSizeLabel(asset.size)}, ${flags.join(", ")})`
    );
  }
  if (duplicates.length > 0) {
    lines.push("");
    lines.push(`  ${duplicates.length} duplicate group(s):`);
    for (const group of duplicates) {
      lines.push(`    • ${group.map((a) => a.path).join("  =  ")}`);
    }
  }
  lines.push("");
  return lines.join("\n");
}

function renderAssetsJson(
  index: AssetIndex,
  unused: AssetRecord[],
  duplicates: AssetRecord[][],
  only: boolean
): string {
  const rows = only ? unused : index.assets;
  return (
    JSON.stringify(
      {
        schemaVersion: 1,
        assetsDir: index.assetsDir,
        // The count must describe the rows that are actually returned.
        count: rows.length,
        total: index.assets.length,
        unused: unused.map((a) => a.path),
        duplicates: duplicates.map((group) => group.map((a) => a.path)),
        assets: rows.map((asset) => ({
          path: asset.path,
          kind: asset.kind,
          size: asset.size,
          hash: asset.hash,
          used: asset.used,
          referencedBy: asset.referencedBy,
        })),
      },
      null,
      2
    ) + "\n"
  );
}

/**
 * Asset manager CLI (`nova assets`): list the project asset index (with unused /
 * duplicate detection), import local files into `assets/`, or remove an asset
 * (refused when still referenced unless `--force`).
 */
export function assetsProject(projectDir: string, options: AssetsCommandOptions = {}): AssetsCommandResult {
  if (!fs.existsSync(projectDir)) {
    return { exitCode: 2, output: "", configError: `Error: Project directory not found: ${projectDir}` };
  }
  const subcommand = options.subcommand ?? "list";

  if (subcommand === "import") {
    const files = options.files ?? [];
    if (files.length === 0) {
      return { exitCode: 2, output: "", configError: "Error: 'nova assets import' requires at least one file." };
    }
    if (options.name !== undefined && files.length > 1) {
      return { exitCode: 2, output: "", configError: "Error: --name can only be used with a single file." };
    }
    const lines: string[] = ["", "Nova assets — import", ""];
    let failures = 0;
    for (const file of files) {
      const abs = path.resolve(process.cwd(), file);
      if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
        lines.push(`  [failed] ${file}: not found`);
        failures += 1;
        continue;
      }
      try {
        const bytes = new Uint8Array(fs.readFileSync(abs));
        const stored = importAsset(projectDir, options.name ?? path.basename(abs), bytes, {
          ...(options.subdir !== undefined ? { subdir: options.subdir } : {}),
        });
        lines.push(`  [${stored.created ? "added" : "reused"}] ${stored.path}`);
      } catch (err) {
        lines.push(`  [failed] ${file}: ${String(err)}`);
        failures += 1;
      }
    }
    lines.push("");
    const output = options.json
      ? JSON.stringify({ schemaVersion: 1, imported: files.length - failures, failed: failures }, null, 2) + "\n"
      : lines.join("\n");
    // A missing/unreadable source file is an invocation error (2), not a
    // project finding.
    return { exitCode: failures > 0 ? 2 : 0, output };
  }

  if (subcommand === "remove") {
    if (options.path === undefined || options.path.length === 0) {
      return { exitCode: 2, output: "", configError: "Error: 'nova assets remove' requires an asset path." };
    }
    let result: RemoveAssetResult;
    try {
      result = removeAsset(projectDir, options.path, { force: options.force === true });
    } catch (err) {
      // A path outside the project is a configuration/invocation error.
      const message = `Error: ${err instanceof Error ? err.message : String(err)}`;
      return { exitCode: 2, output: "", configError: message };
    }
    if (!result.removed) {
      if (result.referencedBy.length > 0) {
        const message = `  Asset '${options.path}' is referenced by: ${result.referencedBy.join(", ")}. Use --force to delete anyway.`;
        return {
          exitCode: 1,
          output: options.json
            ? JSON.stringify({ schemaVersion: 1, removed: false, referencedBy: result.referencedBy }, null, 2) + "\n"
            : message + "\n",
        };
      }
      return {
        exitCode: 1,
        output: options.json
          ? JSON.stringify({ schemaVersion: 1, removed: false, error: "not found" }, null, 2) + "\n"
          : `  Asset not found: ${options.path}\n`,
      };
    }
    return {
      exitCode: 0,
      output: options.json
        ? JSON.stringify({ schemaVersion: 1, removed: true, path: options.path }, null, 2) + "\n"
        : `\n  Removed ${options.path}\n\n`,
    };
  }

  // list
  const index = scanAssets(projectDir);
  const unused = findUnusedAssets(index);
  const duplicates = [...findDuplicates(index).values()];
  const only = options.unused === true && options.duplicates !== true;
  const output = options.json
    ? renderAssetsJson(index, unused, duplicates, only)
    : renderAssetsText(index, unused, duplicates, only);
  return { exitCode: 0, output };
}

export interface MediaCommandOptions {
  /** Source image path (project-relative or absolute). */
  source?: string;
  /** Base name for the generated files. */
  name?: string;
  /** Target widths in CSS pixels (comma separated). */
  widths?: string;
  /** Output formats (comma separated). */
  formats?: string;
  /** Encoder quality. */
  quality?: number;
  /** Also emit 2x variants. */
  retina?: boolean;
  /** Subdirectory under assets/. */
  subdir?: string;
  /** Emit JSON. */
  json?: boolean;
}

export interface MediaCommandResult {
  exitCode: number;
  output: string;
  configError?: string;
}

/**
 * `nova media ladder <image>` — generate a responsive image ladder for a
 * project image and store the hash-addressed variants under `assets/`.
 */
export async function mediaProject(
  projectDir: string,
  options: MediaCommandOptions = {}
): Promise<MediaCommandResult> {
  if (!fs.existsSync(projectDir)) {
    return { exitCode: 2, output: "", configError: `Error: Project directory not found: ${projectDir}` };
  }
  if (options.source === undefined || options.source === "") {
    return { exitCode: 2, output: "", configError: "Error: 'nova media ladder' requires a source image." };
  }

  const widths = options.widths
    ? options.widths
        .split(",")
        .map((w) => Number(w.trim()))
        .filter((w) => Number.isInteger(w) && w > 0)
    : undefined;
  if (options.widths !== undefined && (widths === undefined || widths.length === 0)) {
    return { exitCode: 2, output: "", configError: "Error: --widths expects a comma-separated list of positive integers." };
  }

  const formats = options.formats
    ? (options.formats
        .split(",")
        .map((f) => f.trim().toLowerCase())
        .filter((f) => f === "avif" || f === "webp" || f === "jpeg" || f === "png") as Array<
        "avif" | "webp" | "jpeg" | "png"
      >)
    : undefined;
  if (options.formats !== undefined && (formats === undefined || formats.length === 0)) {
    return {
      exitCode: 2,
      output: "",
      configError: "Error: --formats expects a comma-separated list of avif, webp, jpeg or png.",
    };
  }

  let ladder: Awaited<ReturnType<typeof generateImageLadder>>;
  try {
    ladder = await generateImageLadder({
      projectDir,
      sourcePath: options.source,
      name: options.name,
      widths,
      formats,
      quality: options.quality,
      retina: options.retina === true,
      subdir: options.subdir,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // Missing codecs are a configuration problem (2); a missing source file is
    // an invocation error (2); anything else is internal (3).
    const isConfig =
      /not found/i.test(message) ||
      (err instanceof Error && err.name === "MediaCodecsUnavailableError");
    return {
      exitCode: isConfig ? 2 : 3,
      output: "",
      configError: `Error: ${message}`,
    };
  }

  if (options.json === true) {
    return {
      exitCode: 0,
      output:
        JSON.stringify(
          {
            schemaVersion: 1,
            source: ladder.sourcePath,
            width: ladder.width,
            height: ladder.height,
            lqip: ladder.lqip,
            dominantColor: ladder.dominantColor,
            srcset: ladder.srcset,
            pictureHtml: ladder.pictureHtml,
            variants: ladder.variants,
          },
          null,
          2
        ) + "\n",
    };
  }

  const lines: string[] = ["", "Nova image ladder", ""];
  lines.push(`  Source: ${ladder.sourcePath} (${ladder.width}x${ladder.height})`);
  lines.push(`  Variants: ${ladder.variants.length}`);
  for (const variant of ladder.variants) {
    lines.push(`    ${variant.format.padEnd(5)} ${String(variant.width).padStart(5)}w  ${variant.path}`);
  }
  if (ladder.dominantColor) lines.push(`  Dominant colour: ${ladder.dominantColor}`);
  lines.push("");
  lines.push("  <picture> markup:");
  for (const line of ladder.pictureHtml.split("\n")) {
    lines.push(`    ${line}`);
  }
  lines.push("");
  return { exitCode: 0, output: lines.join("\n") };
}

export interface MediaStreamCommandOptions {
  /** The source video, project-relative or absolute. */
  source?: string;
  /** `"hls"` (default) or `"dash"`. */
  format?: "hls" | "dash";
  /** The rendition widths, comma separated (e.g. "1920,1280,854"). */
  widths?: string;
  /** The segment length in seconds. */
  segmentSeconds?: number;
  /** The directory name under `assets/video/`. */
  name?: string;
  /** Subdirectory under assets/. */
  subdir?: string;
  /** Emit JSON. */
  json?: boolean;
}

/**
 * `nova media hls|dash <video>` - package a project video as an adaptive
 * stream: several renditions behind one manifest, so the player can adapt to
 * the connection.
 */
export async function mediaStreamProject(
  projectDir: string,
  options: MediaStreamCommandOptions = {}
): Promise<MediaCommandResult> {
  if (!fs.existsSync(projectDir)) {
    return { exitCode: 2, output: "", configError: `Error: Project directory not found: ${projectDir}` };
  }
  if (options.source === undefined || options.source === "") {
    const format = options.format ?? "hls";
    return {
      exitCode: 2,
      output: "",
      configError: `Error: 'nova media ${format}' requires a source video.`,
    };
  }

  let widths: number[] | undefined;
  if (options.widths !== undefined) {
    const parsed = options.widths
      .split(",")
      .map((w) => Number(w.trim()))
      .filter((w) => Number.isInteger(w) && w > 0);
    if (parsed.length === 0) {
      return {
        exitCode: 2,
        output: "",
        configError: "Error: --widths expects a comma-separated list of positive integers.",
      };
    }
    widths = parsed;
  }

  if (
    options.segmentSeconds !== undefined &&
    (!Number.isFinite(options.segmentSeconds) || options.segmentSeconds <= 0)
  ) {
    return {
      exitCode: 2,
      output: "",
      configError: "Error: --segment-seconds expects a positive number.",
    };
  }

  let stream: Awaited<ReturnType<typeof generateVideoRenditions>>;
  try {
    stream = await generateVideoRenditions({
      projectDir,
      sourcePath: options.source,
      format: options.format ?? "hls",
      renditions: widths?.map((width) => ({ width })),
      segmentSeconds: options.segmentSeconds,
      name: options.name,
      subdir: options.subdir,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // A missing source file is an invocation error (2); a missing FFmpeg is a
    // configuration problem (2); anything else is internal (3).
    const isConfig =
      /not found/i.test(message) ||
      /ffmpeg|ffprobe/i.test(message) ||
      (err instanceof Error && err.name === "MediaCodecsUnavailableError");
    return { exitCode: isConfig ? 2 : 3, output: "", configError: `Error: ${message}` };
  }

  if (options.json === true) {
    return {
      exitCode: 0,
      output:
        JSON.stringify(
          {
            schemaVersion: 1,
            source: stream.sourcePath,
            format: stream.format,
            path: stream.path,
            manifest: stream.manifestPath,
            renditions: stream.renditions,
            files: stream.files,
            bytes: stream.bytes,
            videoHtml: stream.videoHtml,
          },
          null,
          2
        ) + "\n",
    };
  }

  const lines: string[] = ["", `Nova adaptive stream (${stream.format.toUpperCase()})`, ""];
  lines.push(`  Source: ${stream.sourcePath}`);
  lines.push(`  Stored in: ${stream.path}`);
  lines.push(`  Manifest: ${stream.manifestPath}`);
  lines.push(`  Renditions: ${stream.renditions.length}`);
  for (const rendition of stream.renditions) {
    lines.push(`    ${String(rendition.width).padStart(5)}w  ${rendition.bitrateKbps} kbps`);
  }
  lines.push(`  Files: ${Object.keys(stream.files).length} (${stream.bytes} bytes)`);
  lines.push("");
  lines.push("  <video> markup:");
  lines.push(`    ${stream.videoHtml}`);
  lines.push("");
  return { exitCode: 0, output: lines.join("\n") };
}

export interface MediaSpriteCommandOptions {
  /** The source video, project-relative or absolute. */
  source?: string;
  /** The width of one frame in the sheet. */
  frameWidth?: number;
  /** The height of one frame in the sheet. */
  frameHeight?: number;
  /** The number of columns. */
  columns?: number;
  /** The number of rows. */
  rows?: number;
  /** How many frames are sampled per second. */
  framesPerSecond?: number;
  /** The file name of the stored sheet. */
  name?: string;
  /** Subdirectory under assets/. */
  subdir?: string;
  /** Emit JSON. */
  json?: boolean;
}

/**
 * `nova media sprite <video>` - build a hover-preview sprite sheet (a grid of
 * frames in one image) and store it in the project.
 */
export async function mediaSpriteProject(
  projectDir: string,
  options: MediaSpriteCommandOptions = {}
): Promise<MediaCommandResult> {
  if (!fs.existsSync(projectDir)) {
    return { exitCode: 2, output: "", configError: `Error: Project directory not found: ${projectDir}` };
  }
  if (options.source === undefined || options.source === "") {
    return {
      exitCode: 2,
      output: "",
      configError: "Error: 'nova media sprite' requires a source video.",
    };
  }

  let sprite: Awaited<ReturnType<typeof generateVideoSprite>>;
  try {
    sprite = await generateVideoSprite({
      projectDir,
      sourcePath: options.source,
      frameWidth: options.frameWidth,
      frameHeight: options.frameHeight,
      columns: options.columns,
      rows: options.rows,
      framesPerSecond: options.framesPerSecond,
      name: options.name,
      subdir: options.subdir,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const isConfig =
      /not found/i.test(message) || /ffmpeg|ffprobe/i.test(message);
    return { exitCode: isConfig ? 2 : 3, output: "", configError: `Error: ${message}` };
  }

  if (options.json === true) {
    return {
      exitCode: 0,
      output: JSON.stringify({ schemaVersion: 1, ...sprite }, null, 2) + "\n",
    };
  }

  const lines: string[] = ["", "Nova video sprite sheet", ""];
  lines.push(`  Source: ${sprite.sourcePath}`);
  lines.push(`  Stored in: ${sprite.path}`);
  lines.push(`  Sheet: ${sprite.width}x${sprite.height} (${sprite.columns}x${sprite.rows} frames of ${sprite.frameWidth}x${sprite.frameHeight})`);
  lines.push("");
  lines.push("  CSS:");
  lines.push(`    ${sprite.css}`);
  lines.push("");
  return { exitCode: 0, output: lines.join("\n") };
}

export interface MediaAudioCommandOptions {
  /** The source audio (or video) file, project-relative or absolute. */
  source?: string;
  /** The output format: mp3 (default), ogg or m4a. */
  preset?: string;
  /** The audio bitrate, e.g. "128k". */
  bitrate?: string;
  /** Trim: where the output starts (seconds). */
  startSec?: number;
  /** Trim: how long the output is (seconds). */
  durationSec?: number;
  /** The file name of the stored audio. */
  name?: string;
  /** Emit JSON. */
  json?: boolean;
}

/**
 * `nova media audio <source>` - convert an audio file (or the audio track of a
 * video) to mp3 / ogg / m4a through the same FFmpeg engine the video pipeline
 * uses (F-50), and store it under assets/audio/.
 */
export async function mediaAudioProject(
  projectDir: string,
  options: MediaAudioCommandOptions = {}
): Promise<MediaCommandResult> {
  if (!fs.existsSync(projectDir)) {
    return { exitCode: 2, output: "", configError: `Error: Project directory not found: ${projectDir}` };
  }
  if (options.source === undefined || options.source === "") {
    return {
      exitCode: 2,
      output: "",
      configError: "Error: 'nova media audio' requires a source audio file.",
    };
  }
  const preset = options.preset === "ogg" || options.preset === "m4a" ? options.preset : "mp3";

  let asset: Awaited<ReturnType<typeof processMediaToAsset>>;
  try {
    const params: Record<string, unknown> = { preset };
    if (options.bitrate !== undefined) params.bitrate = options.bitrate;
    const trim =
      options.startSec !== undefined &&
      Number.isFinite(options.startSec) &&
      options.startSec >= 0 &&
      options.durationSec !== undefined &&
      Number.isFinite(options.durationSec) &&
      options.durationSec > 0;
    if (trim) {
      params.start = options.startSec;
      params.duration = options.durationSec;
    }
    const stem =
      path
        .basename(options.source, path.extname(options.source))
        .replace(/[^\w.-]+/g, "-")
        .replace(/^-+|-+$/g, "") || "audio";
    asset = await processMediaToAsset({
      projectDir,
      sourcePath: options.source,
      kind: "audio.transcode",
      params,
      fileName: stem + (trim ? "-trim" : "") + "." + preset,
      subdir: "audio",
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const isConfig =
      /not found/i.test(message) ||
      /ffmpeg|ffprobe/i.test(message) ||
      (err instanceof Error && err.name === "MediaCodecsUnavailableError");
    return { exitCode: isConfig ? 2 : 3, output: "", configError: `Error: ${message}` };
  }

  if (options.json === true) {
    return {
      exitCode: 0,
      output: JSON.stringify({ schemaVersion: 1, ...asset }, null, 2) + "\n",
    };
  }

  const lines: string[] = ["", "Nova audio", ""];
  lines.push(`  Source: ${options.source}`);
  lines.push(`  Stored in: ${asset.path}`);
  lines.push(`  Format: ${asset.format} (${asset.bytes} bytes${asset.cached ? ", cached" : ""})`);
  lines.push("");
  lines.push("  <audio> markup:");
  lines.push(`    <audio controls src="${asset.path}"></audio>`);
  lines.push("");
  return { exitCode: 0, output: lines.join("\n") };
}

export interface Media3dCommandOptions {
  /** The source model file (a .glb, .gltf or .ktx2). */
  source?: string;
  /** Emit JSON. */
  json?: boolean;
}

/**
 * `nova media model <file>` - store a 3D model in the hash-addressed asset
 * store (F-56). Nova validates the container's magic bytes and records the
 * file; rendering the model is the island's job (F-54), so the output is the
 * path and the suggested `<widget>` markup.
 */
export async function mediaModelProject(
  projectDir: string,
  options: Media3dCommandOptions = {}
): Promise<MediaCommandResult> {
  if (!fs.existsSync(projectDir)) {
    return { exitCode: 2, output: "", configError: `Error: Project directory not found: ${projectDir}` };
  }
  if (options.source === undefined || options.source === "") {
    return {
      exitCode: 2,
      output: "",
      configError: "Error: 'nova media model' requires a source model file (.glb, .gltf or .ktx2).",
    };
  }
  const sourcePath = path.isAbsolute(options.source) ? options.source : path.join(projectDir, options.source);
  if (!fs.existsSync(sourcePath)) {
    return { exitCode: 2, output: "", configError: `Error: Source file not found: ${options.source}` };
  }
  const bytes = new Uint8Array(fs.readFileSync(sourcePath));
  const analysis = analyze3dFile(bytes);
  if (!analysis.recognized) {
    return {
      exitCode: 2,
      output: "",
      configError:
        "Error: Unrecognized 3D container. Expected GLB ('glTF' magic), glTF JSON ('asset.version') or KTX 2.0.",
    };
  }

  const stem =
    path
      .basename(sourcePath, path.extname(sourcePath))
      .replace(/[^\w.-]+/g, "-")
      .replace(/^-+|-+$/g, "") || "model";
  let asset: ReturnType<typeof importAsset>;
  try {
    const ext = path.extname(sourcePath).toLowerCase() || ".glb";
    asset = importAsset(projectDir, `${stem}${ext}`, bytes, { subdir: "models" });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { exitCode: 3, output: "", configError: `Error: ${message}` };
  }

  if (options.json === true) {
    return {
      exitCode: 0,
      output: JSON.stringify({ schemaVersion: 1, ...asset, analysis }, null, 2) + "\n",
    };
  }
  const lines: string[] = ["", "Nova model", ""];
  lines.push(`  Source: ${options.source}`);
  lines.push(`  Stored in: ${asset.path}`);
  lines.push(
    `  Format: ${analysis.format}${analysis.version !== undefined ? ` (version ${analysis.version})` : ""} (${analysis.bytes} bytes)`
  );
  lines.push("");
  lines.push("  Render it with an island (F-54): `nova add three --scaffold model-viewer`, then:");
  lines.push(`    <widget src="/src/islands/model-viewer.ts" props:src="${asset.path}" />`);
  lines.push("");
  return { exitCode: 0, output: lines.join("\n") };
}

export interface MediaModelOptimizeOptions {
  /** The source model file (a .glb or .gltf already in the project). */
  source?: string;
  /** Skip the Draco compression pass. */
  noDraco?: boolean;
  /** KTX2 supercompression for the model's textures ("ktx2", "webp", ...). */
  textureCompress?: string;
  /** The tool to run (default "gltf-transform"); "node /path/tool.js" style setups pass toolCommand + toolArgs instead. */
  toolCommand?: string;
  toolArgs?: string[];
  /** Emit JSON. */
  json?: boolean;
}

/**
 * `nova media model-optimize <glb>` (F-56 v2): run the configured 3D tool
 * (gltf-transform by default) over a stored model - Draco for the geometry,
 * optional KTX2/WebP for the textures - and store the result hash-addressed.
 * The tool is external: Nova never bundles a mesh encoder.
 */
export async function mediaModelOptimizeProject(
  projectDir: string,
  options: MediaModelOptimizeOptions = {}
): Promise<MediaCommandResult> {
  if (!fs.existsSync(projectDir)) {
    return { exitCode: 2, output: "", configError: `Error: Project directory not found: ${projectDir}` };
  }
  if (options.source === undefined || options.source === "") {
    return {
      exitCode: 2,
      output: "",
      configError: "Error: 'nova media model-optimize' requires a stored .glb/.gltf source.",
    };
  }
  const sourceAbs = resolveAssetPath(projectDir, options.source.replace(/^\/+/, ""));
  if (!fs.existsSync(sourceAbs)) {
    return { exitCode: 2, output: "", configError: `Error: Source file not found: ${options.source}` };
  }
  const tool = path.basename(options.toolCommand ?? "gltf-transform");
  // F-56 v3: when the tool must resolve on PATH, probe it first so a missing
  // install reads as an actionable config error instead of a raw spawn stack.
  // Custom toolCommand/toolArgs setups (node /path/tool.js) are picked up by
  // the pipeline's own ENOENT classification.
  let toolVersion: string | undefined;
  if (!options.toolCommand) {
    const probe = spawnSync("gltf-transform", ["--version"], { encoding: "utf8", timeout: 20000 });
    if (probe.error) {
      const code = (probe.error as { code?: string }).code;
      // ENOENT = not installed; EINVAL on Windows = a .cmd npm shim that a
      // shell:false spawn cannot execute. Both read as "unusable on PATH".
      if (code === "ENOENT" || code === "EINVAL") {
        return {
          exitCode: 2,
          output: "",
          configError:
            "Error: 'gltf-transform' is not on PATH or is a .cmd shim this spawn cannot execute - install it with 'npm i -g @gltf-transform/cli' and point at its CLI script with --tool node --tool-arg <path-to-cli.js>.",
        };
      }
      return { exitCode: 3, output: "", configError: `Error: The 3D tool probe failed: ${String(probe.error)}` };
    }
    const versionLine = `${probe.stdout ?? ""}${probe.stderr ?? ""}`.trim().split(/\r?\n/) ?? [];
    const candidate = versionLine[0]?.trim();
    if (candidate && /^\d/.test(candidate)) toolVersion = candidate;
  }

  const stem =
    path
      .basename(sourceAbs, path.extname(sourceAbs))
      .replace(/[^\w.-]+/g, "-")
      .replace(/^-+|-+$/g, "") || "model";

  let asset: Awaited<ReturnType<typeof processMediaToAsset>>;
  try {
    const params: Record<string, unknown> = {};
    if (options.toolCommand) params.toolCommand = options.toolCommand;
    if (options.toolArgs && options.toolArgs.length > 0) params.toolArgs = options.toolArgs;
    if (options.noDraco) params.compress = false;
    if (options.textureCompress) params.textureCompress = options.textureCompress;
    asset = await processMediaToAsset({
      projectDir,
      sourcePath: path.relative(projectDir, sourceAbs) || options.source,
      kind: "model.optimize",
      params,
      fileName: `${stem}-optimized.glb`,
      subdir: "models",
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const isConfig =
      /gltf-transform|tool/i.test(message) && /ENOENT|not recognized|not found/i.test(message);
    return { exitCode: isConfig ? 2 : 3, output: "", configError: `Error: ${message}` };
  }

  if (options.json === true) {
    return {
      exitCode: 0,
      output: JSON.stringify({ schemaVersion: 1, ...asset }, null, 2) + "\n",
    };
  }
  const lines: string[] = ["", "Nova model optimize", ""];
  lines.push(`  Source: ${options.source}`);
  lines.push(`  Stored in: ${asset.path}`);
  lines.push(`  Format: ${asset.format} (${asset.bytes} bytes${asset.cached ? ", cached" : ""})`);
  lines.push(`  Tool: ${tool}${toolVersion ? ` ${toolVersion}` : ""}`);
  lines.push("");
  return { exitCode: 0, output: lines.join("\n") };
}

export interface MediaCutoutOptions {
  /** The source image (project-relative, e.g. `assets/images/hero.png`). */
  source?: string;
  /** The background-removal adapter id. Default "default". */
  adapter?: string;
  /** The tool the adapter should run (`--tool`, default "rembg"). */
  tool?: string;
  /** The tool wrapper argument (`--tool-arg`, e.g. a CLI script path). */
  toolArg?: string;
  /** The model the runtime serves (`--model`, default "u2net"). */
  model?: string;
  /** Emit JSON. */
  json?: boolean;
}

/**
 * `nova media cutout <image>` (MED-03 / F-51): remove the background with a
 * registered model adapter, store the cutout hash-addressed, and keep the
 * original untouched (the restore is a no-op: both files stay in the asset
 * store). No adapter is bundled - a project registers one.
 */
export async function mediaCutoutProject(
  projectDir: string,
  options: MediaCutoutOptions = {}
): Promise<MediaCommandResult> {
  if (!fs.existsSync(projectDir)) {
    return { exitCode: 2, output: "", configError: `Error: Project directory not found: ${projectDir}` };
  }
  if (options.source === undefined || options.source === "") {
    return {
      exitCode: 2,
      output: "",
      configError: "Error: 'nova media cutout' requires a source image.",
    };
  }
  const adapterId = options.adapter ?? "default";
  // `--adapter rembg`: the first shipping runtime. The tool options are part
  // of the command, so the adapter is constructed from them on each run.
  if (adapterId === "rembg" || adapterId.startsWith("rembg-")) {
    ensureRembgAdapter({
      tool: options.tool,
      toolArg: options.toolArg,
      ...(options.model ? { model: options.model } : {}),
    });
  }
  let result: RemoveBackgroundResult;
  try {
    result = await removeBackgroundToAsset({
      projectDir,
      sourcePath: options.source,
      adapterId,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const isConfig =
      /No background-removal adapter|Source image not found|Source media not found|ENOENT|pip install rembg|runtime is not reachable/i.test(message);
    return { exitCode: isConfig ? 2 : 3, output: "", configError: `Error: ${message}` };
  }

  if (options.json === true) {
    return {
      exitCode: 0,
      output: JSON.stringify({ schemaVersion: 1, ...result }, null, 2) + "\n",
    };
  }
  const lines: string[] = ["", "Nova cutout", ""];
  lines.push(`  Source: ${result.originalPath} (kept)`);
  lines.push(`  Stored in: ${result.path}`);
  lines.push(`  Model: ${result.model} (${result.bytes} bytes${result.created ? "" : ", cached"})`);
  lines.push("");
  return { exitCode: 0, output: lines.join("\n") };
}

export interface DeployCommandOptions {
  /** The target id ("vercel", "netlify", "cloudflare", "github", "s3", "rsync"). */
  target?: string;
  /** The environment name (default "production"). */
  environment?: string;
  /** Publish to production (the default for the "production" environment). */
  production?: boolean;
  /** Minify the exported site. */
  minify?: boolean;
  /** Generate the responsive image variants. */
  optimizeAssets?: boolean;
  /** Route-level code splitting: each route becomes its own chunk (F-07). */
  split?: boolean;
  /** Plan the deployment but do not run it: print what would have happened. */
  dryRun?: boolean;
  /** Emit JSON. */
  json?: boolean;
}

export interface DeployCommandResult {
  exitCode: number;
  /** Whether the command succeeded. */
  ok: boolean;
  output: string;
  configError?: string;
  /** The release that was published. */
  release?: DeployRelease;
}

/**
 * `nova deploy --target <id>` - export the project, apply the environment's
 * configuration and publish it (GAP-DEP-01).
 */
export async function deployProjectResult(
  projectDir: string,
  options: DeployCommandOptions = {}
): Promise<DeployCommandResult> {
  if (!fs.existsSync(projectDir)) {
    return {
      exitCode: 2,
      ok: true,
      output: "",
      configError: `Error: Project directory not found: ${projectDir}`,
    };
  }

  const targetId = options.target ?? "";
  const target = findDeployTarget(targetId);
  if (!target) {
    const known = DEPLOY_TARGETS.map((entry) => entry.id).join(", ");
    return {
      exitCode: 2,
      ok: true,
      output: "",
      configError: `Error: Unknown deploy target '${targetId}'. Known targets: ${known}.`,
    };
  }

  const config = loadDeployConfig(projectDir);
  if (config.problems.length > 0) {
    return {
      exitCode: 2,
      ok: true,
      output: "",
      configError: `Error: ${config.problems.join("; ")}`,
    };
  }

  const environmentName = options.environment ?? "production";
  // A project without a deploy configuration is still deployable: production
  // has an empty environment (no variables, no public path override).
  const environment =
    config.environments[environmentName] ??
    (environmentName === "production" && config.problems.length === 0
      ? { name: environmentName }
      : undefined);
  if (!environment) {
    const known = Object.keys(config.environments).join(", ") || "(none)";
    return {
      exitCode: 2,
      ok: true,
      output: "",
      configError: `Error: Unknown environment '${environmentName}'. Known environments: ${known}.`,
    };
  }

  const production = options.production ?? environmentName === "production";
  const releaseId = newReleaseId();

  // A dry run needs no artifact: the plan follows from the target and the
  // environment alone, so nothing is exported and no tool is required.
  if (options.dryRun === true) {
    const commands = target.plan({
      projectDir: path.resolve(projectDir),
      siteDir: releaseArtifactDir(projectDir, releaseId),
      environment: environmentName,
      production,
      vars: { ...(config.environments[environmentName]?.vars ?? {}), ...(config.environments[environmentName]?.target ?? {}) },
      releaseId,
      target: target.id,
    });
    if (options.json === true) {
      return {
        exitCode: 0,
        ok: true,
        output: JSON.stringify({ schemaVersion: 1, dryRun: true, target: target.id, environment: environmentName, production, commands }, null, 2) + "\n",
      };
    }
    const lines = ["", `Dry run: ${target.name}${production ? " (production)" : ""}`, ""];
    lines.push("  Commands:");
    if (commands.length === 0) {
      lines.push("    (none - the target publishes the site itself)");
    } else {
      for (const command of commands) {
        lines.push(`    ${command.command} ${command.args.join(" ")}`);
      }
    }
    lines.push("");
    return { exitCode: 0, ok: true, output: lines.join("\n") };
  }

  const artifactDir = releaseArtifactDir(projectDir, releaseId);

  // 1. Export the static site into the release artifact.
  const exported = await exportProjectResultAsync(projectDir, path.relative(projectDir, artifactDir), {
    minify: options.minify === true,
    optimizeAssets: options.optimizeAssets === true,
    split: options.split === true,
  });
  if (!exported.ok) {
    return {
      exitCode: exported.exitCode === 0 ? 3 : exported.exitCode,
      ok: false,
      output: "",
      configError: `Error: The export failed (exit code ${exported.exitCode}).`,
    };
  }

  // 1b. The manifest of the artifact (F-08): every chunk with its hash. The
  // deploy verifies that what it is about to publish is complete, and compares
  // it with the last release so an incremental upload knows what changed.
  const buildManifest = readBuildManifest(artifactDir);
  if (buildManifest !== undefined) {
    const missing = missingArtifactFiles(artifactDir, buildManifest);
    if (missing.length > 0) {
      return {
        exitCode: 3,
        ok: false,
        output: "",
        configError: `Error: The exported artifact is incomplete (missing ${missing
          .slice(0, 5)
          .join(", ")}${missing.length > 5 ? ", ..." : ""}).`,
      };
    }
  }
  const previousRelease = loadDeployLedger(projectDir)
    .filter(
      (entry) =>
        entry.target === target.id &&
        entry.environment === environmentName &&
        entry.result?.status === "published"
    )
    .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))[0];
  const previousManifest =
    previousRelease !== undefined
      ? readBuildManifest(path.join(path.resolve(projectDir), previousRelease.artifact))
      : undefined;
  const chunkDiff = diffBuildManifests(previousManifest, buildManifest);
  const totalBytes = (buildManifest?.files ?? []).reduce((sum, file) => sum + file.bytes, 0);

  // 2. Apply the environment's configuration to the exported site.
  const replaced = applyEnvironmentConfig(artifactDir, { ...environment, name: environmentName }, environment.publicPath);

  // 3. Plan the publication.
  const context: DeployTargetContext = {
    projectDir: path.resolve(projectDir),
    siteDir: artifactDir,
    environment: environmentName,
    production,
    vars: { ...(environment.vars ?? {}), ...(environment.target ?? {}) },
    releaseId,
    target: target.id,
  };
  const commands = target.plan(context);

  const missing = missingDeployTools(target);
  if (missing.length > 0) {
    return {
      exitCode: 2,
      ok: true,
      output: "",
      configError:
        `Error: ${target.name} needs ${missing.join(", ")} on the PATH. ` +
        (target.missingHint ?? ""),
    };
  }

  // 4. Publish.
  let output = "";
  try {
    const execution = runDeployPlan(commands);
    output = execution.output;
    // A target that needs no external tool publishes itself.
    if (target.publish) target.publish(context);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    recordRelease(projectDir, {
      id: releaseId,
      target: target.id,
      environment: environmentName,
      production,
      createdAt: new Date().toISOString(),
      artifact: path.relative(path.resolve(projectDir), artifactDir).split(path.sep).join("/"),
      result: { status: "failed" },
    });
    return {
      exitCode: 3,
      ok: true,
      output: "",
      configError: `Error: The deployment failed: ${message}`,
    };
  }

  // 5. Record the release, so it can be listed and rolled back.
  const release: DeployRelease = {
    id: releaseId,
    target: target.id,
    environment: environmentName,
    production,
    createdAt: new Date().toISOString(),
    artifact: path.relative(path.resolve(projectDir), artifactDir).split(path.sep).join("/"),
    result: { status: "published" },
  };
  recordRelease(projectDir, release);

  const chunkSummary =
    buildManifest === undefined
      ? undefined
      : {
          files: buildManifest.files.length,
          bytes: totalBytes,
          changed: chunkDiff.changed.length,
          unchanged: chunkDiff.unchanged,
          ...(previousRelease !== undefined ? { since: previousRelease.id } : {}),
        };

  if (options.json === true) {
    return {
      exitCode: 0,
      ok: true,
      output:
        JSON.stringify({ schemaVersion: 1, release, commands, replaced, ...(chunkSummary !== undefined ? { chunks: chunkSummary } : {}) }, null, 2) +
        "\n",
      release,
    };
  }

  const lines: string[] = ["", `Deployed to ${target.name}`, ""];
  lines.push(`  Release: ${releaseId}`);
  lines.push(`  Environment: ${environmentName}${production ? " (production)" : ""}`);
  lines.push(`  Artifact: ${release.artifact}`);
  lines.push(`  Variables replaced: ${replaced}`);
  if (chunkSummary !== undefined) {
    lines.push(
      `  Chunks: ${chunkSummary.files} file(s) (${(chunkSummary.bytes / 1024).toFixed(1)} KB), ` +
        `${chunkSummary.changed} changed` +
        (previousRelease !== undefined ? `, ${chunkSummary.unchanged} unchanged since ${chunkSummary.since}` : "")
    );
  }
  lines.push("");
  lines.push("  Commands:");
  for (const command of commands) {
    lines.push(`    ${command.command} ${command.args.join(" ")}`);
  }
  lines.push("");
  return { exitCode: 0, ok: true, output: lines.join("\n"), release };
}

/** `nova deploy list` - the recorded releases of the project. */
export function deployListResult(projectDir: string, options: { json?: boolean } = {}): DeployCommandResult {
  if (!fs.existsSync(projectDir)) {
    return { exitCode: 2, ok: false, output: "", configError: `Error: Project directory not found: ${projectDir}` };
  }
  const releases = loadDeployLedger(projectDir);
  if (options.json === true) {
    return {
      exitCode: 0,
      ok: true,
      output: JSON.stringify({ schemaVersion: 1, count: releases.length, releases }, null, 2) + "\n",
    };
  }
  const lines: string[] = ["", "Nova deployments", ""];
  if (releases.length === 0) {
    lines.push("  (none yet)");
  }
  for (const release of releases) {
    lines.push(
      `  ${release.id}  ${release.target}  ${release.environment}` +
        `${release.production ? " (production)" : ""}  ${release.createdAt}  ${release.result?.status ?? ""}`
    );
  }
  lines.push("");
  return { exitCode: 0, ok: true, output: lines.join("\n") };
}

/**
 * `nova deploy rollback <release>` - publish a previous release again.
 *
 * The artifact of the release is kept, so the rollback re-publishes exactly
 * what was published before - it does not rebuild the project.
 */
export async function deployRollbackResult(
  projectDir: string,
  releaseId: string,
  options: DeployCommandOptions = {}
): Promise<DeployCommandResult> {
  if (!fs.existsSync(projectDir)) {
    return { exitCode: 2, ok: false, output: "", configError: `Error: Project directory not found: ${projectDir}` };
  }
  const releases = loadDeployLedger(projectDir);
  const release = releases.find((entry) => entry.id === releaseId);
  if (!release) {
    return {
      exitCode: 2,
      ok: true,
      output: "",
      configError: `Error: Unknown release '${releaseId}'. Run 'nova deploy list' to see the releases.`,
    };
  }

  const target = findDeployTarget(release.target);
  if (!target) {
    return {
      exitCode: 2,
      ok: true,
      output: "",
      configError: `Error: The target '${release.target}' of that release is unknown.`,
    };
  }

  const artifactDir = path.join(path.resolve(projectDir), release.artifact);
  if (!fs.existsSync(artifactDir)) {
    return {
      exitCode: 2,
      ok: true,
      output: "",
      configError: `Error: The artifact of release '${releaseId}' is gone ('${release.artifact}').`,
    };
  }

  const config = loadDeployConfig(projectDir);
  const environment = config.environments[release.environment] ?? {};
  const newId = newReleaseId();
  const context: DeployTargetContext = {
    projectDir: path.resolve(projectDir),
    siteDir: artifactDir,
    environment: release.environment,
    production: release.production,
    vars: { ...(environment.vars ?? {}), ...(environment.target ?? {}) },
    releaseId: newId,
    target: target.id,
  };
  const commands = target.plan(context);

  const missing = missingDeployTools(target);
  if (missing.length > 0) {
    return {
      exitCode: 2,
      ok: true,
      output: "",
      configError: `Error: ${target.name} needs ${missing.join(", ")} on the PATH.`,
    };
  }

  let output = "";
  try {
    output = runDeployPlan(commands).output;
    if (target.publish) target.publish(context);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { exitCode: 3, ok: false, output: "", configError: `Error: The rollback failed: ${message}` };
  }

  const rolledBack: DeployRelease = {
    id: newId,
    target: release.target,
    environment: release.environment,
    production: release.production,
    createdAt: new Date().toISOString(),
    artifact: release.artifact,
    result: { status: "published", rollbackOf: release.id },
  };
  recordRelease(projectDir, rolledBack);

  if (options.json === true) {
    return {
      exitCode: 0,
      ok: true,
      output: JSON.stringify({ schemaVersion: 1, release: rolledBack, commands }, null, 2) + "\n",
      release: rolledBack,
    };
  }

  return {
    exitCode: 0,
    ok: true,
    output:
      `\n Rolled back ${target.name} to release ${release.id} (published as ${newId}).\n`,
    release: rolledBack,
  };
}

export interface PackageCommandOptions {
  /** The package name ("@scope/pkg"). */
  name?: string;
  /** The version spec (e.g. "^1.2.0"). */
  spec?: string;
  /** Install it as a development dependency. */
  dev?: boolean;
  /** Emit JSON. */
  json?: boolean;
  /**
   * Also scaffold an island that imports the package (F-54). The value is the
   * island file name ("model-viewer" -> src/islands/model-viewer.ts).
   */
  scaffold?: string;
}

export interface PackageCommandResult {
  exitCode: number;
  ok: boolean;
  output: string;
  configError?: string;
  /** The packages of the project after the command. */
  packages?: ProjectPackage[];
  /** The diagnostics (a resolution failure is `NOVA-EXT-8001`). */
  diagnostics?: Diagnostic[];
}

/** The result of scaffolding an island for a freshly added package. */
export interface ScaffoldIslandResult {
  /** The project-relative file that was written (undefined when skipped). */
  file?: string;
  /** True when the file already existed and was left untouched. */
  existed: boolean;
  /** The suggested `widget` markup, when the island was written. */
  usage?: string;
}

const SCAFFOLD_ISLAND_DIR = "src/islands";

/** The import binding a package name maps to (`@x/y` -> XY, `three` -> Three). */
function scaffoldImportAlias(pkg: string): string {
  const parts = pkg.replace(/^@/, "").split(/\W+/).filter(Boolean);
  const name = parts.map((p) => p[0].toUpperCase() + p.slice(1)).join("") || "Package";
  return /^[A-Za-z]\w*$/.test(name) ? name : "Library";
}

function scaffoldIslandTemplate(name: string, pkg: string): string {
  const alias = scaffoldImportAlias(pkg);
  if (pkg === "three") {
    return `// ${name} island (F-54): a Three.js scene hosted by the widget element.
// Nova does not have a 3D engine: Three.js does the WebGL, Nova does the page.
import * as THREE from "three";

export interface Props {
  /** A CSS color for the background. */
  background?: string;
}

export default function mount(api: {
  root: HTMLElement;
  props: Props;
  onState(cb: (state: Record<string, unknown>) => void): void;
}): void {
  const width = api.root.clientWidth || 480;
  const height = api.root.clientHeight || 320;
  const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
  renderer.setSize(width, height);
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  api.root.appendChild(renderer.domElement);

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(api.props.background ?? "#101018");
  const camera = new THREE.PerspectiveCamera(60, width / height, 0.1, 100);
  camera.position.set(0, 1.2, 4);

  const orbit = new THREE.Mesh(
    new THREE.TorusKnotGeometry(0.8, 0.28, 128, 32),
    new THREE.MeshStandardMaterial({ color: 0x6f8cff, roughness: 0.3 })
  );
  scene.add(orbit);
  scene.add(new THREE.HemisphereLight(0xffffff, 0x222233, 1.2));

  const clock = new THREE.Clock();
  let raf = 0;
  const render = (): void => {
    orbit.rotation.y = clock.getElapsedTime() * 0.4;
    orbit.rotation.x = clock.getElapsedTime() * 0.2;
    renderer.render(scene, camera);
    raf = requestAnimationFrame(render);
  };
  render();

  api.onState(() => {});
  return () => {
    cancelAnimationFrame(raf);
    renderer.dispose();
  };
}
`;
  }
  return `// ${name} island: mounted by the widget element (F-82), wired to "${pkg}".
import ${alias} from "${pkg}";

export interface Props {
  [key: string]: unknown;
}

export default function mount(api: {
  root: HTMLElement;
  props: Props;
  setState(value: Record<string, unknown>): void;
  action(name: string, payload?: unknown): Promise<unknown>;
}): void {
  // Replace this with the library's setup. The island owns its DOM.
  const node = document.createElement("div");
  node.textContent = \`${name} (imported from "${pkg}")\`;
  api.root.appendChild(node);
}
`;
}

/**
 * Scaffold an island file for a freshly added package (F-54). The island is
 * the extension point: any external library the project installed can be
 * imported there and mounted beneath a `widget` element.
 */
export function scaffoldIslandEntry(
  projectDir: string,
  name: string,
  pkg: string
): ScaffoldIslandResult {
  if (!/^[a-z][a-z0-9-]*$/i.test(name)) {
    return { file: undefined, existed: false };
  }
  const fileName = `${name}${/\.ts$/i.test(name) ? "" : ".ts"}`;
  const dir = path.join(projectDir, SCAFFOLD_ISLAND_DIR);
  const file = path.join(dir, fileName);
  const relative = `src/islands/${fileName}`;
  if (fs.existsSync(file)) {
    return { file: relative, existed: true };
  }
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, scaffoldIslandTemplate(name.replace(/\.ts$/i, ""), pkg), "utf8");
  return {
    file: relative,
    existed: false,
    usage: `<widget src="/src/islands/${fileName}" props:module="${pkg}" />`,
  };
}

/**
 * `nova add <package>` - install a package into the project and record it in
 * the manifest (GAP-EXT-01).
 *
 * The install is driven by the package manager, with `--ignore-scripts`: a
 * package's install script is arbitrary code, and Nova does not run it
 * automatically (PERM-2).
 */
export function addPackageResult(
  projectDir: string,
  options: PackageCommandOptions = {}
): PackageCommandResult {
  const root = path.resolve(projectDir);
  if (!fs.existsSync(root)) {
    return {
      exitCode: 2,
      ok: false,
      output: "",
      configError: `Error: Project directory not found: ${projectDir}`,
    };
  }
  if (!options.name || options.name.trim().length === 0) {
    return {
      exitCode: 2,
      ok: false,
      output: "",
      configError: "Error: 'nova add' requires a package name.",
    };
  }
  if (!fs.existsSync(path.join(root, "nova.project.json"))) {
    return {
      exitCode: 2,
      ok: false,
      output: "",
      configError: `Error: No 'nova.project.json' found in ${projectDir}.`,
    };
  }

  const command = planPackageInstall(root, options.name, options.spec, { dev: options.dev });
  // The dependency the install added: a spec that is not a registry name
  // ("file:../pkg") only tells us the name after it was installed.
  const before = readProjectDependencies(root);
  // The project needs its own manifest, or the package manager would install
  // into a surrounding workspace instead.
  ensureProjectPackageJson(root);
  try {
    runPackageCommand(command);
  } catch (err) {
    const stderr = String((err as { stderr?: string })?.stderr ?? "").trim();
    const message =
      stderr.split(/\r?\n/).filter(Boolean).slice(-1)[0] ??
      (err instanceof Error ? err.message : String(err));
    const diagnostic = packageResolutionDiagnostic(options.name, message);
    return {
      exitCode: 1,
      ok: false,
      output: "",
      configError: `Error: ${diagnostic.message}`,
      diagnostics: [diagnostic],
    };
  }

  const after = readProjectDependencies(root);
  const added = Object.keys(after).filter((name) => !(name in before));
  const installedName = added[0] ?? parsePackageSpec(options.name).name;

  // Record the package in the manifest.
  const manifest = readManifest(root);
  const packages = { ...((manifest.packages as Record<string, string>) ?? {}) };
  packages[installedName] = options.spec ?? after[installedName] ?? "latest";
  manifest.packages = packages;
  writeManifest(root, manifest);

  // The install script of the package did **not** run (PERM-2). If the
  // project granted it explicitly, run it now - and only for this package.
  const packageDir = path.join(root, "node_modules", ...installedName.split("/"));
  const scripts = readInstallScripts(packageDir);
  const store = loadPermissions(root);
  const scriptApproved =
    scripts.length > 0 && isGranted(store, installedName, CAPABILITY_INSTALL_SCRIPT);
  let scriptRan = false;
  let scriptError: string | undefined;
  if (scripts.length > 0 && scriptApproved) {
    try {
      // The scripts the package actually declares, in the lifecycle order.
      for (const script of scripts) {
        runPackageScript(packageDir, script);
      }
      scriptRan = true;
    } catch (err) {
      scriptError = err instanceof Error ? err.message : String(err);
    }
  }

  const installed = readProjectPackages(root);
  // F-54: optionally scaffold the island that imports the package.
  let scaffold: ScaffoldIslandResult | undefined;
  if (options.scaffold !== undefined) {
    scaffold = scaffoldIslandEntry(root, options.scaffold, installedName);
    if (scaffold.file === undefined) {
      return {
        exitCode: 2,
        ok: false,
        output: "",
        configError:
          "Error: --scaffold expects an island file name like 'model-viewer' (letters, digits, dashes).",
      };
    }
  }
  if (options.json === true) {
    return {
      exitCode: 0,
      ok: true,
      output:
        JSON.stringify(
          { schemaVersion: 1, packages: installed, scaffold: scaffold ?? null },
          null,
          2
        ) + "\n",
      packages: installed,
    };
  }

  const entry = installed.find((pkg) => pkg.name === installedName);
  const lines: string[] = ["", `Added ${installedName}`];
  lines.push(`  Version: ${entry?.installed ?? packages[installedName]}`);
  lines.push(`  Manifest: ${MANIFEST_FILE}`);
  if (scripts.length > 0) {
    if (scriptApproved) {
      lines.push(
        scriptRan
          ? `  Install script: ran (approved in ${PERMISSION_CONFIG_FILE})`
          : `  Install script: FAILED - ${scriptError ?? "unknown error"}`
      );
    } else {
      lines.push(
        `  Install script: NOT run - ${installedName} declares ${scripts.join(", ")}`
      );
      lines.push(
        `    Grant it in ${PERMISSION_CONFIG_FILE} if the package really needs it:`
      );
      lines.push(`      [[permissions]]`);
      lines.push(`      package = "${installedName}"`);
      lines.push(`      capability = "${CAPABILITY_INSTALL_SCRIPT}"`);
      lines.push(`      reason = "why the package needs it"`);
    }
  }
  if (scaffold) {
    lines.push(
      scaffold.existed
        ? `  Island scaffold: ${scaffold.file} (already existed - left untouched)`
        : `  Island scaffold: ${scaffold.file}`
    );
    if (scaffold.usage) {
      lines.push(`  Use it in a page:`);
      lines.push(`    ${scaffold.usage}`);
    }
  }
  lines.push("");
  return { exitCode: 0, ok: true, output: lines.join("\n"), packages: installed };
}

/** `nova packages remove <package>` - remove a package from the project. */
export function removePackageResult(
  projectDir: string,
  options: PackageCommandOptions = {}
): PackageCommandResult {
  const root = path.resolve(projectDir);
  if (!options.name || options.name.trim().length === 0) {
    return {
      exitCode: 2,
      ok: false,
      output: "",
      configError: "Error: 'nova packages remove' requires a package name.",
    };
  }

  const manifest = readManifest(root);
  const packages = { ...((manifest.packages as Record<string, string>) ?? {}) };
  if (!(options.name in packages)) {
    return {
      exitCode: 2,
      ok: false,
      output: "",
      configError: `Error: The project does not depend on '${options.name}'.`,
    };
  }

  try {
    runPackageCommand(planPackageRemove(root, options.name));
  } catch (err) {
    const stderr = String((err as { stderr?: string })?.stderr ?? "").trim();
    const message =
      stderr.split(/\r?\n/).filter(Boolean).slice(-1)[0] ??
      (err instanceof Error ? err.message : String(err));
    const diagnostic = packageResolutionDiagnostic(options.name, message, "remove");
    return {
      exitCode: 1,
      ok: false,
      output: "",
      configError: `Error: ${diagnostic.message}`,
      diagnostics: [diagnostic],
    };
  }

  delete packages[options.name];
  manifest.packages = packages;
  writeManifest(root, manifest);

  const remaining = readProjectPackages(root);
  if (options.json === true) {
    return {
      exitCode: 0,
      ok: true,
      output: JSON.stringify({ schemaVersion: 1, packages: remaining }, null, 2) + "\n",
      packages: remaining,
    };
  }
  return {
    exitCode: 0,
    ok: true,
    output: `\n Removed ${options.name}\n`,
    packages: remaining,
  };
}

/** `nova packages list` - the packages of the project. */
export function listPackagesResult(
  projectDir: string,
  options: { json?: boolean } = {}
): PackageCommandResult {
  const packages = readProjectPackages(projectDir);
  if (options.json === true) {
    return {
      exitCode: 0,
      ok: true,
      output:
        JSON.stringify(
          { schemaVersion: 1, count: packages.length, packages },
          null,
          2
        ) + "\n",
      packages,
    };
  }
  const lines: string[] = ["", "Nova packages", ""];
  if (packages.length === 0) {
    lines.push("  (the project has no packages)");
  }
  const store = loadPermissions(path.resolve(projectDir));
  for (const pkg of packages) {
    const installed = pkg.installed_ ? pkg.installed : "not installed";
    const packageDir = path.join(
      path.resolve(projectDir),
      "node_modules",
      ...pkg.name.split("/")
    );
    const scripts = pkg.installed_ ? readInstallScripts(packageDir) : [];
    const note =
      scripts.length > 0
        ? isGranted(store, pkg.name, CAPABILITY_INSTALL_SCRIPT)
          ? " (install script granted)"
          : " (install script did NOT run - not granted)"
        : "";
    lines.push(`  ${pkg.name}  ${pkg.spec}  (${installed})${note}`);
  }
  lines.push("");
  return { exitCode: 0, ok: true, output: lines.join("\n"), packages };
}

/**
 * `nova packages permissions` - what the installed packages ask for, and what
 * the project has granted.
 *
 * Nothing is granted by default: a capability that is not listed here is
 * denied.
 */
export function packagesPermissionsResult(
  projectDir: string,
  options: { json?: boolean } = {}
): PackageCommandResult {
  const root = path.resolve(projectDir);
  const store = loadPermissions(root);
  const packages = readProjectPackages(root);

  const rows: Array<{
    package: string;
    scripts: string[];
    scriptGranted: boolean;
    fs: string[];
    network: string[];
    fsGranted: string[];
    networkGranted: string[];
  }> = [];

  for (const pkg of packages) {
    const packageDir = path.join(root, "node_modules", ...pkg.name.split("/"));
    if (!fs.existsSync(packageDir)) continue;
    const scripts = readInstallScripts(packageDir);
    const declared = readDeclaredCapabilities(packageDir);
    rows.push({
      package: pkg.name,
      scripts,
      scriptGranted: isGranted(store, pkg.name, CAPABILITY_INSTALL_SCRIPT),
      fs: declared.fs,
      network: declared.network,
      fsGranted: declared.fs.filter((scope) => isGranted(store, pkg.name, `fs:${scope}`)),
      networkGranted: declared.network.filter((host) => isGranted(store, pkg.name, `network:${host}`)),
    });
  }

  if (options.json === true) {
    return {
      exitCode: 0,
      ok: true,
      output:
        JSON.stringify(
          { schemaVersion: 1, grants: store.grants, problems: store.problems, packages: rows },
          null,
          2
        ) + "\n",
    };
  }

  const lines: string[] = ["", "Nova package permissions", ""];
  lines.push("  Nothing is granted by default: a capability that is not listed is denied.");
  lines.push("");
  if (rows.length === 0) {
    lines.push("  (the project has no installed packages)");
  }
  for (const row of rows) {
    lines.push(`  ${row.package}`);
    if (row.scripts.length > 0) {
      lines.push(
        `    install script (${row.scripts.join(", ")}): ${
          row.scriptGranted ? "granted" : "DENIED - the script did not run"
        }`
      );
    }
    for (const scope of row.fs) {
      lines.push(
        `    filesystem ${scope}: ${
          row.fsGranted.includes(scope) ? "granted" : "denied"
        }`
      );
    }
    for (const host of row.network) {
      lines.push(
        `    network ${host}: ${
          row.networkGranted.includes(host) ? "granted" : "denied"
        }`
      );
    }
    if (row.scripts.length === 0 && row.fs.length === 0 && row.network.length === 0) {
      lines.push("    (declares no capabilities)");
    }
  }
  lines.push("");
  for (const problem of store.problems) {
    lines.push(`  ${problem}`);
  }
  return { exitCode: 0, ok: true, output: lines.join("\n") };
}

export interface DevServerHandle {  server: DevServer;
  port: number;
  stop: () => Promise<void>;
}

export async function devProject(
  projectDir: string,
  port = 3000,
  options: { environment?: string; vars?: Record<string, string>; replay?: boolean } = {}
): Promise<DevServerHandle> {
  const manifestPath = path.join(projectDir, "nova.project.json");
  let manifest: { name: string; entry: string } | undefined;
  if (fs.existsSync(manifestPath)) {
    let rawJson: unknown;
    try {
      rawJson = JSON.parse(fs.readFileSync(manifestPath, "utf-8"));
    } catch {
      const msg = `Error: Malformed 'nova.project.json' in ${projectDir}`;
      console.error(msg);
      throw new Error(msg);
    }

    const manifestVal = validateProjectManifest(rawJson);
    if (!manifestVal.valid || !manifestVal.manifest) {
      console.error(`Error: Invalid project manifest in ${manifestPath}`);
      for (const d of manifestVal.diagnostics) {
        console.error(`  [${d.severity.toUpperCase()}] ${d.code}: ${d.message}`);
      }
      throw new Error(`Invalid project manifest in ${manifestPath}`);
    }
    manifest = manifestVal.manifest;
  } else {
    // Plain folder workspace: `nova dev` in any directory previews that
    // directory as-is (HTML/CSS/JS, or any tech stack). Nova's visual
    // features only activate for `.nv` files.
    console.log(`  No 'nova.project.json' here - previewing ${projectDir} as a plain folder workspace.`);
  }

  const server = new DevServer();
  // F-64: the deploy environment's variables are injected into every served
  // page as `window.__NOVA_ENV__`, so `getFlag()` sees the same flags in
  // preview as in a deployed site.
  if (options.environment || (options.vars && Object.keys(options.vars).length > 0)) {
    server.setDeployEnvironment(options.environment ?? "", options.vars ?? {});
  }
  // F-31: the dev server's write endpoints require the Studio's capability
  // token, so a drive-by page from another origin cannot save or import.
  server.enableCapabilityGating();
  // F-67 v1: `nova dev --replay` records consented interaction streams of the
  // previewed pages (`GET /__nova_api/replay` lists the sessions).
  if (options.replay === true) server.enableReplayRecording();
  // The plugin host asks the permission store whether a capability was
  // approved, before every privileged call a plugin makes.
  const permissions = loadPermissions(projectDir);
  const actualPort = await server.start(projectDir, port, "127.0.0.1", {
    // `nova dev` in any folder is a preview server: a plain directory
    // (HTML/CSS/JS, or any tech stack) previews as-is, while Nova's visual
    // features only activate for `.nv` files.
    bindAnyFolder: true,
    resolveCapability: (packageName: string, capability: string) =>
      isGranted(permissions, packageName, capability),
  });

  const recovery = server.getRecoveryReport();
  if (recovery.recovered.length > 0 || recovery.failed.length > 0) {
    console.log(`\n  Recovered ${recovery.recovered.length} interrupted write(s) from the previous session.`);
    for (const item of recovery.recovered) {
      if (item.action !== "cleaned" || item.target) {
        console.log(`    [${item.action}] ${item.target || item.transactionId} — ${item.detail}`);
      }
    }
    for (const item of recovery.failed) {
      console.warn(`    [failed] ${item.target || item.transactionId} — ${item.detail}`);
    }
  }

  console.log(`\n  Nova dev server running at: http://127.0.0.1:${actualPort}`);
  console.log(`  Visual Studio available at: http://127.0.0.1:${actualPort}/__nova_studio`);
  if (manifest) {
    console.log(`  Live preview watching project: ${manifest.name} (${manifest.entry})\n`);
  } else {
    console.log(`  Live preview watching folder: ${projectDir}\n`);
  }

  // Debounced file watcher for live-reload updates
  let debounceTimer: NodeJS.Timeout | undefined;
  let watcher: fs.FSWatcher | undefined;
  let stopped = false;

  let sigintHandler: (() => void) | undefined;
  let sigtermHandler: (() => void) | undefined;

  const stop = async () => {
    if (stopped) return;
    stopped = true;
    if (sigintHandler) {
      process.removeListener("SIGINT", sigintHandler);
      sigintHandler = undefined;
    }
    if (sigtermHandler) {
      process.removeListener("SIGTERM", sigtermHandler);
      sigtermHandler = undefined;
    }
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = undefined;
    }
    if (watcher) {
      try {
        watcher.close();
      } catch {}
      watcher = undefined;
    }
    await server.stop();
  };

  sigintHandler = () => {
    stop().finally(() => process.exit(0));
  };
  sigtermHandler = () => {
    stop().finally(() => process.exit(0));
  };

  process.once("SIGINT", sigintHandler);
  process.once("SIGTERM", sigtermHandler);

  if (fs.existsSync(projectDir)) {
    try {
      watcher = fs.watch(projectDir, { recursive: true }, (_eventType, filename) => {
        if (stopped) return;
        if (filename && (filename.endsWith(".nv") || filename.endsWith(".json"))) {
          if (debounceTimer) clearTimeout(debounceTimer);
          debounceTimer = setTimeout(() => {
            if (!stopped) {
              server.notifyUpdate(filename);
            }
          }, 100);
        }
      });
    } catch {
      // Ignore if recursive file watching is unsupported
    }
  }

  return { server, port: actualPort, stop };
}

// ---------------------------------------------------------------------------
// Diagnostics presentation (`nova diagnostics`) and code help (`nova explain`)
// Reference: research docs/nova_diagnostics_design.md, Section 6 & 10.
// ---------------------------------------------------------------------------

export const NOVA_VERSION = "0.1.0";

function compareDiagnosticsAdapter(a: Diagnostic, b: Diagnostic): number {
  return compareDiagnostics(a as unknown as NovaDiagnostic, b as unknown as NovaDiagnostic);
}

export type DiagnosticsFormat = "text" | "json" | "sarif";

export interface DiagnosticsCommandOptions {
  format?: string;
  out?: string;
  quiet?: boolean;
  verbose?: boolean;
  strict?: boolean;
  maxWarnings?: number;
}

export interface DiagnosticsCounts {
  errors: number;
  warnings: number;
  info: number;
  hints: number;
  total: number;
}

export interface ExplainResult {
  exitCode: number;
  output: string;
  info?: DiagnosticCodeInfo;
}

export interface DiagnosticsCommandResult {
  exitCode: number;
  diagnostics: Diagnostic[];
  counts: DiagnosticsCounts;
  output: string;
  outputPath?: string;
  configError?: string;
}

export interface NormalizedFixEdit {
  uri: string;
  range: Range;
  newText: string;
}

export interface NormalizedFix {
  id: string;
  title: string;
  kind: CodeAction["kind"];
  risk: CodeAction["risk"];
  preferred: boolean;
  applicability: CodeAction["applicability"];
  edits: NormalizedFixEdit[];
  previewSummary?: string;
}

export interface NormalizedRelated {
  message: string;
  uri?: string;
  range?: Range;
}

export interface NormalizedDiagnostic {
  id: string;
  code: string;
  severity: Severity;
  impact: Impact;
  recovery: Recovery;
  title: string;
  message: string;
  origin: string;
  phase?: string;
  fingerprint: string;
  uri?: string;
  range?: Range;
  related: NormalizedRelated[];
  fixes: NormalizedFix[];
  help?: Diagnostic["help"];
  details?: Diagnostic["details"];
  tags?: Diagnostic["tags"];
  projectRevision: number;
  documentVersion?: number;
}

function emptyCounts(): DiagnosticsCounts {
  return { errors: 0, warnings: 0, info: 0, hints: 0, total: 0 };
}

export function countDiagnostics(diagnostics: readonly Diagnostic[]): DiagnosticsCounts {
  const counts = emptyCounts();
  for (const diag of diagnostics) {
    switch (diag.severity) {
      case "error":
        counts.errors++;
        break;
      case "warning":
        counts.warnings++;
        break;
      case "info":
        counts.info++;
        break;
      case "hint":
        counts.hints++;
        break;
    }
    counts.total++;
  }
  return counts;
}

export function computeExitCode(counts: DiagnosticsCounts, options: DiagnosticsCommandOptions): number {
  if (counts.errors > 0) return 1;
  if (options.strict === true && counts.warnings > 0) return 1;
  if (options.maxWarnings !== undefined && counts.warnings > options.maxWarnings) return 1;
  return 0;
}

function getLineStarts(source: string): number[] {
  const starts = [0];
  for (let i = 0; i < source.length; i++) {
    if (source.charCodeAt(i) === 10 /* \n */) {
      starts.push(i + 1);
    }
  }
  return starts;
}

function offsetToPosition(lineStarts: number[], length: number, offset: number): Position {
  const clamped = Math.max(0, Math.min(offset, length));
  let low = 0;
  let high = lineStarts.length - 1;
  let line = 0;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (lineStarts[mid] <= clamped) {
      line = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return { line: line + 1, character: clamped - lineStarts[line] + 1 };
}

/**
 * Reads project-confined source files and converts absolute character offsets
 * into 1-based line/column ranges, caching both lookups. Paths outside the
 * project root are never read (full filesystem paths are not leaked).
 */
class DiagnosticsSourceResolver {
  private readonly sources = new Map<string, string | undefined>();
  private readonly lineStarts = new Map<string, number[]>();

  public constructor(private readonly projectDir: string) {}

  private resolveFile(uri: string): string | undefined {
    if (uri === "") return undefined;
    let candidate = uri;
    if (candidate.startsWith("file://")) {
      try {
        candidate = fileURLToPath(candidate);
      } catch {
        return undefined;
      }
    }
    const base = path.resolve(this.projectDir);
    const absolute = path.isAbsolute(candidate) ? path.resolve(candidate) : path.resolve(base, candidate);
    const relative = path.relative(base, absolute);
    if (relative === "" || path.isAbsolute(relative)) {
      return undefined;
    }
    if (relative === ".." || relative.startsWith(`..${path.sep}`)) {
      return undefined;
    }
    return absolute;
  }

  public getSource(uri: string): string | undefined {
    if (this.sources.has(uri)) return this.sources.get(uri);
    let value: string | undefined;
    const file = this.resolveFile(uri);
    if (file !== undefined) {
      try {
        value = fs.readFileSync(file, "utf-8");
      } catch {
        value = undefined;
      }
    }
    this.sources.set(uri, value);
    return value;
  }

  public getRange(uri: string, start: number, end: number): Range | undefined {
    const source = this.getSource(uri);
    if (source === undefined) return undefined;
    let starts = this.lineStarts.get(uri);
    if (starts === undefined) {
      starts = getLineStarts(source);
      this.lineStarts.set(uri, starts);
    }
    const safeEnd = end < start ? start : end;
    return {
      start: offsetToPosition(starts, source.length, start),
      end: offsetToPosition(starts, source.length, safeEnd),
    };
  }
}

function normalizeRelated(
  location: SourceLocation,
  message: string,
  resolver: DiagnosticsSourceResolver
): NormalizedRelated {
  const range = resolver.getRange(location.uri, location.start, location.end);
  return {
    message,
    ...(location.uri !== "" ? { uri: location.uri } : {}),
    ...(range !== undefined ? { range } : {}),
  };
}

function normalizeFix(action: CodeAction, resolver: DiagnosticsSourceResolver): NormalizedFix {
  const edits: NormalizedFixEdit[] = [];
  for (const edit of action.edits ?? []) {
    const range = resolver.getRange(edit.uri, edit.start, edit.end);
    if (range !== undefined) {
      edits.push({ uri: edit.uri, range, newText: edit.newText });
    }
  }
  return {
    id: action.id,
    title: action.title,
    kind: action.kind,
    risk: action.risk,
    preferred: action.preferred === true,
    applicability: action.applicability,
    edits,
    ...(action.previewSummary !== undefined ? { previewSummary: action.previewSummary } : {}),
  };
}

function normalizeDiagnostic(diag: Diagnostic, resolver: DiagnosticsSourceResolver): NormalizedDiagnostic {
  const uri = diag.primary?.uri;
  let range: Range | undefined = diag.range;
  if (range === undefined && diag.primary !== undefined && uri !== undefined) {
    range = resolver.getRange(uri, diag.primary.start, diag.primary.end);
  }
  const related = (diag.related ?? []).map((rel) =>
    normalizeRelated(rel.location, rel.message, resolver)
  );
  const fixes = (diag.fixes ?? []).map((action) => normalizeFix(action, resolver));
  return {
    id: diag.id,
    code: diag.code,
    severity: diag.severity,
    impact: diag.impact,
    recovery: diag.recovery,
    title: diag.title,
    message: diag.message,
    origin: diag.origin,
    ...(diag.phase !== undefined ? { phase: diag.phase } : {}),
    fingerprint: diag.fingerprint,
    ...(uri !== undefined ? { uri } : {}),
    ...(range !== undefined ? { range } : {}),
    related,
    fixes,
    ...(diag.help !== undefined ? { help: diag.help } : {}),
    ...(diag.details !== undefined ? { details: diag.details } : {}),
    ...(diag.tags !== undefined ? { tags: diag.tags } : {}),
    projectRevision: diag.projectRevision,
    ...(diag.documentVersion !== undefined ? { documentVersion: diag.documentVersion } : {}),
  };
}

function severityLabel(severity: Severity, color: boolean): string {
  const label = severity.toUpperCase().padEnd(7);
  if (!color) return label;
  const ansi: Record<Severity, string> = {
    error: "\u001b[31m",
    warning: "\u001b[33m",
    info: "\u001b[36m",
    hint: "\u001b[90m",
  };
  return `${ansi[severity]}${label}\u001b[0m`;
}

function formatLocation(diag: NormalizedDiagnostic): string {
  if (diag.uri === undefined || diag.uri === "") return "<project>";
  if (diag.range === undefined) return diag.uri;
  return `${diag.uri}:${diag.range.start.line}:${diag.range.start.character}`;
}

export function renderTextDiagnostics(
  diagnostics: readonly NormalizedDiagnostic[],
  counts: DiagnosticsCounts,
  options: { quiet?: boolean; verbose?: boolean; color?: boolean } = {}
): string {
  const color = options.color === true;
  const visible =
    options.quiet === true ? diagnostics.filter((diag) => diag.severity === "error") : diagnostics;
  const lines: string[] = [];

  for (const diag of visible) {
    lines.push(`${formatLocation(diag)}  ${severityLabel(diag.severity, color)}  ${diag.code}  ${diag.title}`);
    if (options.verbose === true || diag.severity === "error") {
      lines.push(`    ${diag.message}`);
    }
    if (options.verbose === true) {
      for (const rel of diag.related) {
        lines.push(`    related: ${rel.message}`);
      }
      for (const fix of diag.fixes) {
        lines.push(`    fix [${fix.risk}] ${fix.title}`);
      }
    }
  }

  if (visible.length > 0) lines.push("");
  lines.push(
    `Summary: ${counts.errors} error(s), ${counts.warnings} warning(s), ${counts.info} info, ${counts.hints} hint(s) — ${counts.total} total`
  );
  return lines.join("\n") + "\n";
}

export function renderJsonDiagnostics(
  diagnostics: readonly NormalizedDiagnostic[],
  counts: DiagnosticsCounts
): string {
  const report = {
    schemaVersion: 1,
    tool: "nova",
    toolVersion: NOVA_VERSION,
    summary: {
      errors: counts.errors,
      warnings: counts.warnings,
      info: counts.info,
      hints: counts.hints,
      total: counts.total,
    },
    diagnostics,
  };
  return JSON.stringify(report, null, 2) + "\n";
}

function sarifLevel(severity: Severity): "error" | "warning" | "note" {
  switch (severity) {
    case "error":
      return "error";
    case "warning":
      return "warning";
    case "info":
    case "hint":
      return "note";
  }
}

function sarifRegion(range: Range): Record<string, number> {
  return {
    startLine: range.start.line,
    startColumn: range.start.character,
    endLine: range.end.line,
    endColumn: range.end.character,
  };
}

function sarifFix(action: NormalizedFix): Record<string, unknown> | undefined {
  if (action.edits.length === 0) return undefined;
  const byUri = new Map<string, NormalizedFixEdit[]>();
  for (const edit of action.edits) {
    const list = byUri.get(edit.uri);
    if (list === undefined) {
      byUri.set(edit.uri, [edit]);
    } else {
      list.push(edit);
    }
  }
  const artifactChanges: Array<Record<string, unknown>> = [];
  for (const [uri, edits] of byUri) {
    artifactChanges.push({
      artifactLocation: { uri },
      replacements: edits.map((edit) => ({
        deletedRegion: sarifRegion(edit.range),
        insertedContent: { text: edit.newText },
      })),
    });
  }
  return {
    description: { text: action.title },
    artifactChanges,
  };
}

export function renderSarifDiagnostics(
  diagnostics: readonly NormalizedDiagnostic[],
  counts: DiagnosticsCounts
): string {
  const ruleIndexByCode = new Map<string, number>();
  const rules: Array<Record<string, unknown>> = [];

  for (const diag of diagnostics) {
    if (ruleIndexByCode.has(diag.code)) continue;
    const info = getDiagnosticCodeInfo(diag.code);
    ruleIndexByCode.set(diag.code, rules.length);
    rules.push({
      id: diag.code,
      name: diag.code,
      shortDescription: { text: info?.title ?? diag.title },
      fullDescription: { text: info?.summary ?? diag.message },
      help: { text: info?.remedy ?? "See the diagnostic message for details." },
      defaultConfiguration: { level: sarifLevel(info?.defaultSeverity ?? diag.severity) },
      properties: { category: info?.area ?? "UNKNOWN" },
    });
  }

  const results = diagnostics.map((diag) => {
    const locations: Array<Record<string, unknown>> = [];
    if (diag.uri !== undefined && diag.uri !== "") {
      locations.push({
        physicalLocation: {
          artifactLocation: { uri: diag.uri },
          ...(diag.range !== undefined ? { region: sarifRegion(diag.range) } : {}),
        },
      });
    }

    let relatedId = 0;
    const relatedLocations = diag.related.map((rel) => {
      const entry: Record<string, unknown> = {
        id: relatedId++,
        message: { text: rel.message },
      };
      if (rel.uri !== undefined && rel.uri !== "") {
        entry.physicalLocation = {
          artifactLocation: { uri: rel.uri },
          ...(rel.range !== undefined ? { region: sarifRegion(rel.range) } : {}),
        };
      }
      return entry;
    });

    const fixes: Array<Record<string, unknown>> = [];
    for (const action of diag.fixes) {
      const mapped = sarifFix(action);
      if (mapped !== undefined) fixes.push(mapped);
    }

    const properties: Record<string, unknown> = {
      id: diag.id,
      code: diag.code,
      severity: diag.severity,
      impact: diag.impact,
      recovery: diag.recovery,
      origin: diag.origin,
      fingerprint: diag.fingerprint,
      projectRevision: diag.projectRevision,
    };
    if (diag.phase !== undefined) properties.phase = diag.phase;
    if (diag.documentVersion !== undefined) properties.documentVersion = diag.documentVersion;

    return {
      ruleId: diag.code,
      ruleIndex: ruleIndexByCode.get(diag.code) ?? 0,
      level: sarifLevel(diag.severity),
      message: { text: diag.message },
      locations,
      ...(relatedLocations.length > 0 ? { relatedLocations } : {}),
      ...(fixes.length > 0 ? { fixes } : {}),
      properties: { nova: properties },
    };
  });

  const sarif = {
    $schema: "https://docs.oasis-open.org/sarif/sarif/v2.1.0/os/schemas/sarif-schema-2.1.0.json",
    version: "2.1.0",
    runs: [
      {
        tool: {
          driver: {
            name: "Nova",
            version: NOVA_VERSION,
            rules,
          },
        },
        invocations: [{ executionSuccessful: counts.errors === 0 }],
        results,
      },
    ],
  };
  return JSON.stringify(sarif, null, 2) + "\n";
}

function failedResult(exitCode: number, configError: string): DiagnosticsCommandResult {
  return { exitCode, diagnostics: [], counts: emptyCounts(), output: "", configError };
}

export function diagnosticsProject(
  projectDir: string,
  options: DiagnosticsCommandOptions = {}
): DiagnosticsCommandResult {
  const format = options.format ?? "text";
  if (format !== "text" && format !== "json" && format !== "sarif") {
    return failedResult(2, `Error: Unknown format '${format}'. Expected 'text', 'json' or 'sarif'.`);
  }
  if (
    options.maxWarnings !== undefined &&
    (!Number.isInteger(options.maxWarnings) || options.maxWarnings < 0)
  ) {
    return failedResult(2, "Error: Invalid --max-warnings value. Expected a non-negative integer.");
  }

  let result: PipelineResult;
  try {
    result = ProjectPipeline.check(projectDir);
  } catch (err) {
    return failedResult(3, `Internal failure while checking '${projectDir}': ${String(err)}`);
  }

  // A missing or invalid manifest is a configuration error (2), not a finding.
  if (!result.manifest) {
    const detail = result.diagnostics[0]
      ? `${result.diagnostics[0].code}: ${result.diagnostics[0].message}`
      : "nova.project.json is missing or invalid";
    return failedResult(2, `Error: ${detail}`);
  }

  const diagnostics = [...result.diagnostics].sort(compareDiagnosticsAdapter);
  // Apply the project's `nova.toml` suppressions (GAP-DIAG-06).
  const suppressionConfig = loadSuppressions(projectDir);
  const suppressionResult = applySuppressions(diagnostics, suppressionConfig, {
    catalogCodes: new Set(listDiagnosticCodes().map((info) => info.code)),
  });
  const effective = [...suppressionResult.diagnostics].sort(compareDiagnosticsAdapter);
  const counts = countDiagnostics(effective);
  const resolver = new DiagnosticsSourceResolver(projectDir);
  const items = effective.map((diag) => normalizeDiagnostic(diag, resolver));

  let output: string;
  if (format === "json") {
    output = renderJsonDiagnostics(items, counts);
  } else if (format === "sarif") {
    output = renderSarifDiagnostics(items, counts);
  } else {
    output = renderTextDiagnostics(items, counts, {
      quiet: options.quiet,
      verbose: options.verbose,
    });
  }

  let outputPath: string | undefined;
  if (options.out !== undefined && options.out !== "") {
    try {
      atomicWriteFileSync(options.out, output);
      outputPath = options.out;
    } catch (err) {
      return failedResult(3, `Failed to write diagnostics to '${options.out}': ${String(err)}`);
    }
  }

  return {
    exitCode: computeExitCode(counts, options),
    diagnostics,
    counts,
    output,
    ...(outputPath !== undefined ? { outputPath } : {}),
  };
}

export interface FixCommandOptions {
  code?: string;
  apply?: boolean;
  json?: boolean;
  includeReview?: boolean;
  maxFixes?: number;
}

export interface AvailableFix {
  uri: string;
  code: string;
  fixId: string;
  title: string;
  risk: string;
  preferred: boolean;
  applicability: string;
  previewSummary?: string;
  line?: number;
  character?: number;
}

export interface AppliedFix {
  uri: string;
  code: string;
  fixId: string;
  title: string;
  risk: string;
  transactionId: string;
}

export interface FixCommandResult {
  exitCode: number;
  applied: AppliedFix[];
  available: AvailableFix[];
  output: string;
  configError?: string;
}

function isApplicableFix(action: CodeAction): boolean {
  return (
    action.applicability !== "manual" &&
    action.kind !== "open-help" &&
    Array.isArray(action.edits) &&
    action.edits.length > 0
  );
}

function collectAvailableFixes(
  diagnostics: readonly Diagnostic[],
  codeFilter: string | undefined,
  allowedRisk: (risk: string) => boolean,
  resolver: DiagnosticsSourceResolver
): { diag: Diagnostic; fix: CodeAction }[] {
  const out: { diag: Diagnostic; fix: CodeAction }[] = [];
  for (const diag of diagnostics) {
    if (codeFilter !== undefined && diag.code !== codeFilter) continue;
    for (const fix of diag.fixes ?? []) {
      if (!isApplicableFix(fix)) continue;
      if (!allowedRisk(fix.risk)) continue;
      out.push({ diag, fix });
    }
  }
  return out;
}

function describeAvailable(
  candidates: { diag: Diagnostic; fix: CodeAction }[],
  resolver: DiagnosticsSourceResolver
): AvailableFix[] {
  return candidates.map(({ diag, fix }) => {
    const uri = diag.primary?.uri ?? "";
    const range =
      diag.primary !== undefined ? resolver.getRange(uri, diag.primary.start, diag.primary.end) : undefined;
    return {
      uri,
      code: diag.code,
      fixId: fix.id,
      title: fix.title,
      risk: fix.risk,
      preferred: fix.preferred === true,
      applicability: fix.applicability,
      ...(fix.previewSummary !== undefined ? { previewSummary: fix.previewSummary } : {}),
      ...(range !== undefined ? { line: range.start.line, character: range.start.character } : {}),
    };
  });
}

function renderFixReport(
  available: AvailableFix[],
  applied: AppliedFix[],
  applyRequested: boolean,
  includeReview: boolean
): string {
  const lines = ["Nova quick fixes", ""];

  if (applied.length > 0) {
    lines.push(`Applied ${applied.length} fix${applied.length === 1 ? "" : "es"}:`);
    for (const fix of applied) {
      lines.push(`  <${fix.uri}> ${fix.code}  ${fix.title}  [${fix.risk}] (tx ${fix.transactionId})`);
    }
    lines.push("");
  }

  if (available.length > 0) {
    lines.push(`Available fixes (${available.length}):`);
    for (const fix of available) {
      const loc = fix.line !== undefined ? `${fix.uri}:${fix.line}:${fix.character ?? 1}` : fix.uri;
      lines.push(`  <${loc}> ${fix.code}  ${fix.title}  [${fix.risk}]`);
      if (fix.previewSummary) lines.push(`      ${fix.previewSummary}`);
    }
    lines.push("");
    if (!applyRequested) {
      const safeCount = available.filter((f) => f.risk === "safe").length;
      lines.push(`Run 'nova fix --apply' to apply ${safeCount} safe fix${safeCount === 1 ? "" : "es"}.`);
      if (!includeReview && available.some((f) => f.risk === "review")) {
        lines.push("Review-risk fixes require '--include-review'.");
      }
    }
  } else if (applied.length === 0) {
    lines.push("No applicable quick fixes found.");
  } else {
    lines.push("No remaining applicable quick fixes.");
  }

  return lines.join("\n") + "\n";
}

/**
 * Discover and (optionally) apply quick fixes for a project. Each pass
 * re-runs the pipeline so edits always target fresh offsets; one fix is
 * applied per pass until no applicable fixes remain (or maxFixes is hit).
 */
export function fixProject(projectDir: string, options: FixCommandOptions = {}): FixCommandResult {
  let codeFilter: string | undefined;
  if (options.code !== undefined && options.code.trim() !== "") {
    const resolved = resolveDiagnosticCode(options.code);
    if (resolved === undefined) {
      return {
        exitCode: 2,
        applied: [],
        available: [],
        output: "",
        configError: `Error: Unknown diagnostic code '${options.code}'. Run 'nova explain --list' to see all codes.`,
      };
    }
    codeFilter = resolved;
  }

  const includeReview = options.includeReview === true;
  const allowedRisk = (risk: string): boolean => risk === "safe" || (includeReview && risk === "review");
  const maxFixes = options.maxFixes !== undefined && options.maxFixes > 0 ? options.maxFixes : 100;

  const resolver = new DiagnosticsSourceResolver(projectDir);
  const applied: AppliedFix[] = [];
  let available: AvailableFix[] = [];

  for (let pass = 0; pass < maxFixes; pass++) {
    let result: PipelineResult;
    try {
      result = ProjectPipeline.check(projectDir);
    } catch (err) {
      return {
        exitCode: 3,
        applied,
        available,
        output: "",
        configError: `Internal failure while checking '${projectDir}': ${String(err)}`,
      };
    }

    const candidates = collectAvailableFixes(result.diagnostics, codeFilter, allowedRisk, resolver);
    available = describeAvailable(candidates, resolver);

    if (!options.apply || candidates.length === 0) break;

    candidates.sort((a, b) => (b.fix.preferred === true ? 1 : 0) - (a.fix.preferred === true ? 1 : 0));
    const chosen = candidates[0];
    const uri = chosen.diag.primary?.uri;
    if (uri === undefined || uri === "") break;

    let applyResult: ApplyFixResult;
    try {
      applyResult = applyFix({
        projectDir,
        uri,
        action: chosen.fix,
        documentVersion: chosen.diag.documentVersion,
      });
    } catch (err) {
      return {
        exitCode: 3,
        applied,
        available,
        output: "",
        configError: `Internal failure while applying a fix to '${uri}': ${String(err)}`,
      };
    }

    if (!applyResult.ok) {
      // The chosen fix could not be applied (stale version, no change, ...);
      // stop rather than loop on the same candidate.
      available = available.filter((f) => f.fixId !== chosen.fix.id);
      break;
    }

    applied.push({
      uri,
      code: chosen.diag.code,
      fixId: chosen.fix.id,
      title: chosen.fix.title,
      risk: chosen.fix.risk,
      transactionId: applyResult.transactionId,
    });
  }

  // The available list must reflect the state *after* the applied fixes —
  // otherwise an already-applied fix is still reported as available.
  if (options.apply === true && applied.length > 0) {
    try {
      const finalResult = ProjectPipeline.check(projectDir);
      const finalCandidates = collectAvailableFixes(
        finalResult.diagnostics,
        codeFilter,
        allowedRisk,
        resolver
      );
      available = describeAvailable(finalCandidates, resolver);
    } catch {
      // Keep the last known list if the final check fails.
    }
  }

  const output = options.json === true
    ? JSON.stringify({ applied, available }, null, 2) + "\n"
    : renderFixReport(available, applied, options.apply === true, includeReview);

  return { exitCode: 0, applied, available, output };
}

export function renderCatalogListing(): string {
  const lines: string[] = ["Nova diagnostic catalog", ""];
  const areas = new Map<string, DiagnosticCodeInfo[]>();
  for (const info of listDiagnosticCodes()) {
    const list = areas.get(info.areaName);
    if (list === undefined) {
      areas.set(info.areaName, [info]);
    } else {
      list.push(info);
    }
  }
  for (const [areaName, infos] of areas) {
    lines.push(areaName);
    for (const info of infos) {
      lines.push(`  ${info.code.padEnd(16)} ${info.defaultSeverity.padEnd(8)} ${info.title}`);
    }
    lines.push("");
  }
  lines.push(`Docs: ${DIAGNOSTIC_DOCS_REF}`);
  return lines.join("\n") + "\n";
}

export function renderCodeExplanation(info: DiagnosticCodeInfo): string {
  return [
    `${info.code} — ${info.title}`,
    "",
    `  Area:             ${info.areaName}`,
    `  Default severity: ${info.defaultSeverity}`,
    `  Recovery:         ${info.recovery}`,
    "",
    "What it means",
    `  ${info.summary}`,
    "",
    "Recommended response",
    `  ${info.remedy}`,
    "",
    `Docs: ${DIAGNOSTIC_DOCS_REF}`,
    "",
  ].join("\n");
}

export function explainDiagnosticCode(input: string | undefined): ExplainResult {
  const trimmed = (input ?? "").trim();

  if (trimmed === "--list" || trimmed === "-l" || trimmed === "list") {
    return { exitCode: 0, output: renderCatalogListing() };
  }
  if (trimmed === "") {
    return {
      exitCode: 2,
      output:
        "Error: 'nova explain' requires a diagnostic code, for example: nova explain NOVA-LANG-2001\n" +
        "Run 'nova explain --list' to see all codes.",
    };
  }

  const code = resolveDiagnosticCode(trimmed);
  if (code === undefined) {
    return {
      exitCode: 2,
      output: `Error: Unknown diagnostic code '${trimmed}'. Run 'nova explain --list' to see all codes.`,
    };
  }

  const info = getDiagnosticCodeInfo(code);
  if (info === undefined) {
    return { exitCode: 2, output: `Error: Code '${code}' is not present in the diagnostic catalog.` };
  }

  return { exitCode: 0, output: renderCodeExplanation(info), info };
}

export * from "./lsp.js";
export * from "./mcp.js";
export * from "./contract.js";
export * from "./security.js";
export * from "./deploy.js";
export * from "./packages.js";
export * from "./permissions.js";
export * from "./fonts.js";
export * from "./a11y.js";
export * from "./plugins.js";
export * from "./update.js";
