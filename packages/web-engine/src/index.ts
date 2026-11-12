/**
 * @nova/web-engine - HTML/CSS Compiler, Unified Project Pipeline & Dev Server
 * Renders Nova ElementNode trees to standard web output without third-party frameworks.
 */

import * as http from "node:http";
import * as fs from "node:fs";
import * as path from "node:path";
import * as crypto from "node:crypto";
import { execFileSync, spawn as nodeSpawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import {
  CancellationToken,
  CancellationTokenSource,
  BoundedLRUCache,
  CoalescingTaskQueue,
  MemoryGovernor,
  PERFORMANCE_LIMITS,
  isDevServerRssUnderBudget,
} from "@nova/core";
import type { MemoryGovernorSnapshot } from "@nova/core";
import { Bundler, BundleParams } from "@nova/bundler";
import type { BundleOutput } from "@nova/bundler";
import {
  applyCodeAction,
  applyUndoEdits,
  ApplyContext,
  CodeAction,
  computeTextHash,
  Diagnostic,
  DiagnosticCodes,
  TextEdit,
} from "@nova/diagnostics";
import { Tokenizer, Parser, Token, ParseResult, printNovaComponent, unescapeNovaString, NOVA_ELEMENT_CATALOG, novaAttributeToHtmlName, collectAccessibilityDiagnostics, incrementalTokenize } from "@nova/language";
import {
  ElementNode,
  NovaProjectManifest,
  NovaThemeTokens,
  NovaThemeMode,
  NovaThemePalette,
  NOVA_THEME_PRESETS,
  resolveNovaThemePreset,
  NovaFontSpec,
  NovaScriptSpec,
  NovaStoreSpec,
  NovaThemeAnimationConfig,
  NovaContract,
  NovaRealtimeConfig,
  ProjectGraph,
  validateProjectManifest,
  validateNovaContract,
  validateNovaValue,
  matchContractEndpoint,
  ProjectDocument,
  DocumentOperation,
  ComponentInstantiation,
  ComponentResolution,
  ComponentResolver,
  createComponentRegistry,
} from "@nova/project-model";
import {
  MotionDocument,
  compileMotionToCss,
  compileMotionRuntime,
  parseAnimationNames,
  MOTION_ATTR,
  validateMotion,
} from "@nova/motion";
import { classifyEdit, threeWayMerge } from "./merge.js";
import { generateImageLadder, generateImagePlaceholder, generateVideoRenditions, readImageInfo } from "./media.js";
import { findNovaIcon, novaIconNames } from "./icons.js";
import { novaFontCatalog } from "./font-catalog.js";
import { downloadFontFile, addFontToManifest } from "./font-download.js";
import { metricFallbackCss } from "./font-metrics.js";
  import { PluginHost, discoverPluginComponents, discoverPluginPackageNames, type CapabilityResolver } from "./plugin-host.js";
import type { PluginHotReloadEvent } from "@nova/plugins";
import { registerDiscoveredPlugins } from "@nova/plugins";
import { emitHotReloadEvent } from "@nova/plugins";
import { installExamplePluginHooks } from "@nova/plugins";
import { collectServerMetrics, type Metrics } from "@nova/metrics";
import { createMediaEngine } from "@nova/media";
import type { MediaEngine, MediaEngineStats } from "@nova/media";
import { PipelineScheduler } from "./pipeline.scheduler.js";
import { AssetIndexScheduler } from "./assets.scheduler.js";
import { extractFrameToAsset, processMediaToAsset, removeBackgroundToAsset } from "./media.js";
import { findDuplicates, findUnusedAssets, importAsset, removeAsset, scanAssets, watchAssets } from "@nova/assets";
import type { AssetIndex } from "@nova/assets";
import { AnalysisScheduler } from "./analysis.js";

export * from "./merge.js";
export * from "./media.js";
export * from "./analysis.js";
export * from "./pipeline.scheduler.js";
export * from "./assets.scheduler.js";

/**
 * Cross-compile cache of rendered static subtree HTML fragments (GAP-PERF-01).
 * Keyed by a structural signature, so an edit only re-renders the subtrees whose
 * structure actually changed while untouched static subtrees are served from the
 * cache. Populated by `ProjectPipeline` and shared across compiles.
 */
export type RenderFragmentCache = BoundedLRUCache<string, string>;

/** Hit/miss counters for the incremental-render fragment cache (GAP-PERF-01). */
export interface RenderCacheStats {
  hits: number;
  misses: number;
}

export interface CompileOptions {
  title?: string;
  enableLiveReload?: boolean;
  enableStudioBridge?: boolean;
  enableReactivity?: boolean;
  state?: Record<string, string | number | boolean>;
  /**
   * The data sources of the project: a state key and the URL it is fetched
   * from. The runtime keeps the state as `{ loading, data, error }`.
   */
  loads?: Record<string, string>;
  props?: Record<string, string | number | boolean>;
  theme?: "dark" | "light" | string;
  themePreset?: string;
  themeTokens?: NovaThemeTokens;
  /** The self-hosted fonts: an @font-face per file, the first one is the page's font. */
  fonts?: NovaFontSpec[];
  /**
   * The external libraries injected into every page (F-81): one `<script>`
   * per entry, emitted before the page's own runtime.
   */
  scripts?: NovaScriptSpec[];
  /** The shared stores: state every component can read and write. */
  stores?: Record<string, NovaStoreSpec>;
  /**
   * The API contract: what each endpoint returns. The runtime checks every
   * answer against it, so a backend that changed its shape is reported
   * instead of quietly breaking the page (F-19).
   */
  contract?: NovaContract;
  /**
   * The real-time streams: an SSE endpoint whose events invalidate the
   * queries they name (F-21).
   */
  realtime?: NovaRealtimeConfig;
  customCss?: string;
  port?: number;
  componentResolver?: ComponentResolver;
  cancellationToken?: CancellationToken;
  /** Shared incremental-render fragment cache (GAP-PERF-01). */
  fragmentCache?: RenderFragmentCache;
  /** Optional hit/miss counters incremented during this compile. */
  renderStats?: RenderCacheStats;
  /** Project-level motion document (GAP-MOT-01). */
  motion?: MotionDocument;
  /**
   * F-67 v1: session replay. Enabled pages record consented interaction
   * streams to `/__nova_api/replay`; the runtime is inert without consent.
   */
  replay?: { enabled?: boolean; maxEvents?: number };
}

/**
 * Slot outlet marker (SDK components + any custom resolver). A template element
 * carrying `data-nova-slot="<name>"` receives the instantiation's enclosed
 * children for that slot; the default slot is `"default"`. The marker attribute
 * is consumed during expansion and never reaches the output.
 */
export const NOVA_SLOT_ATTR = "data-nova-slot";

function isComponentResolution(
  value: ElementNode | ComponentResolution
): value is ComponentResolution {
  return typeof value === "object" && value !== null && "root" in value;
}

function cloneElementNode(node: ElementNode): ElementNode {
  return {
    ...node,
    attributes: { ...node.attributes },
    styles: { ...node.styles },
    children: node.children.map((child) =>
      typeof child === "string" ? child : cloneElementNode(child)
    ),
  };
}

/**
 * Replace slot outlets in a resolved component tree with the instantiation's
 * slot content, returning a fresh tree. An outlet with no matching content
 * renders as an empty container.
 */
function fillSlots(
  node: ElementNode,
  slots: Record<string, Array<ElementNode | string>>
): ElementNode {
  // The marker is looked up in both spellings: the author writes
  // `data_nova_slot` in a .nv file (the renderer maps it to `data-nova-slot`),
  // while a component built through the SDK already uses the HTML name.
  const marker =
    node.attributes[NOVA_SLOT_ATTR] ??
    (node.attributes["data_nova_slot"] as string | number | boolean | undefined);
  if (typeof marker === "string") {
    const rest: Record<string, string | number | boolean> = { ...node.attributes };
    delete rest[NOVA_SLOT_ATTR];
    return {
      ...node,
      attributes: rest,
      styles: { ...node.styles },
      children: (slots[marker] ?? []).map((child) =>
        typeof child === "string" ? child : cloneElementNode(child)
      ),
    };
  }
  return {
    ...node,
    attributes: { ...node.attributes },
    styles: { ...node.styles },
    children: node.children.map((child) =>
      typeof child === "string" ? child : fillSlots(child, slots)
    ),
  };
}

/**
 * Expand a custom component node via a resolver, honoring prop defaults and
 * slots. Returns the ready-to-render root plus the merged instance props, or
 * `undefined` when the resolver has no such component.
 */
function resolveComponentNode(
  componentResolver: ComponentResolver,
  node: ElementNode,
  componentProps: Record<string, string | number | boolean> | undefined
): { root: ElementNode; props: Record<string, string | number | boolean> } | undefined {
  const instantiation: ComponentInstantiation = {
    attributes: node.attributes ?? {},
    children: node.children,
  };
  const resolved = componentResolver(node.tag, instantiation);
  if (!resolved) return undefined;
  let root: ElementNode;
  let instanceProps: Record<string, string | number | boolean> | undefined;
  let slots: Record<string, Array<ElementNode | string>>;
  if (isComponentResolution(resolved)) {
    root = resolved.root;
    instanceProps = resolved.props;
    slots = resolved.slots ?? { default: node.children };
  } else {
    root = resolved;
    slots = { default: node.children };
  }
  const props = { ...(componentProps || {}), ...(instanceProps || {}), ...(node.attributes || {}) };
  return { root: fillSlots(root, slots), props };
}

export function atomicWriteFileSync(filePath: string, content: string): void {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const tmpPath = `${filePath}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
  let renameSuccess = false;
  try {
    fs.writeFileSync(tmpPath, content, "utf-8");
    fs.renameSync(tmpPath, filePath);
    renameSuccess = true;
  } finally {
    if (!renameSuccess && fs.existsSync(tmpPath)) {
      try {
        fs.unlinkSync(tmpPath);
      } catch {}
    }
  }
}

// ---------------------------------------------------------------------------
// Crash-safe write transactions (recovery journal)
// Reference: research docs/security.txt (Filesystem safety), GAP-RT-03.
//
// Each journaled write records its intent, keeps a backup of the previous
// content and stages the new content before atomically renaming it into place.
// If Nova crashes part-way, `recoverTransactions` reconciles the project on the
// next start without ever clobbering content it did not write.
// ---------------------------------------------------------------------------

export type RecoveryAction = "rolled-forward" | "rolled-back" | "cleaned" | "failed";

export interface RecoveredTransaction {
  transactionId: string;
  target: string;
  action: RecoveryAction;
  detail: string;
}

export interface RecoveryReport {
  recovered: RecoveredTransaction[];
  failed: RecoveredTransaction[];
}

const JOURNAL_DIR_NAME = path.join(".nova", "journal");

function journalDirectory(projectDir: string): string {
  return path.join(projectDir, JOURNAL_DIR_NAME);
}

function relativeTarget(projectDir: string, targetPath: string): string {
  return path.relative(projectDir, targetPath).split(path.sep).join("/");
}

function removeFileQuietly(filePath: string): void {
  try {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } catch {
    // Best-effort cleanup.
  }
}

/**
 * Atomically writes `content` to `targetPath`, using a crash-safe journal so an
 * interrupted write can be reconciled by `recoverTransactions` on next start.
 * Returns the transaction id.
 */
export function writeFileTransactional(projectDir: string, targetPath: string, content: string): string {
  const safeTarget = assertPathInside(projectDir, targetPath, "Journaled write target");
  const targetDir = path.dirname(safeTarget);
  if (!fs.existsSync(targetDir)) fs.mkdirSync(targetDir, { recursive: true });

  const jdir = journalDirectory(projectDir);
  fs.mkdirSync(jdir, { recursive: true });

  const txId = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const recordPath = path.join(jdir, `${txId}.json`);
  const stagedPath = path.join(jdir, `${txId}.new`);
  const backupPath = path.join(jdir, `${txId}.bak`);

  const hadBackup = fs.existsSync(safeTarget);
  if (hadBackup) {
    atomicWriteFileSync(backupPath, fs.readFileSync(safeTarget, "utf-8"));
  }
  atomicWriteFileSync(stagedPath, content);

  const record = {
    id: txId,
    target: relativeTarget(projectDir, safeTarget),
    hadBackup,
    createdAt: Date.now(),
  };
  atomicWriteFileSync(recordPath, JSON.stringify(record));

  // Commit point: atomically move staged content into place.
  try {
    fs.renameSync(stagedPath, safeTarget);
  } catch (err) {
    // The commit failed. Discard the transaction so a later recovery cannot
    // complete a write that was already reported as failed (the target keeps
    // its original content).
    removeFileQuietly(stagedPath);
    removeFileQuietly(backupPath);
    removeFileQuietly(recordPath);
    throw err;
  }

  // Clean up only after the commit succeeded; the record is removed last so an
  // interrupted cleanup is still detected (and reconciled as "cleaned").
  removeFileQuietly(backupPath);
  removeFileQuietly(recordPath);
  return txId;
}

function sweepJournalOrphans(jdir: string, recovered: RecoveredTransaction[]): void {
  let entries: string[];
  try {
    entries = fs.readdirSync(jdir);
  } catch {
    return;
  }
  const recordIds = new Set(
    entries.filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -".json".length))
  );
  for (const name of entries) {
    const full = path.join(jdir, name);
    if (name.endsWith(".tmp")) {
      removeFileQuietly(full);
      continue;
    }
    const staged = /^(.*)\.(new|bak)$/.exec(name);
    if (staged && !recordIds.has(staged[1])) {
      removeFileQuietly(full);
      recovered.push({
        transactionId: staged[1],
        target: "",
        action: "cleaned",
        detail: "Removed an orphaned staging file.",
      });
    }
  }
}

/**
 * Reconcile any interrupted write transactions for a project. Safe to call on
 * every start: with no journal it is a no-op.
 */
export function recoverTransactions(projectDir: string): RecoveryReport {
  const report: RecoveryReport = { recovered: [], failed: [] };
  const jdir = journalDirectory(projectDir);
  if (!fs.existsSync(jdir)) return report;

  let entries: string[];
  try {
    entries = fs.readdirSync(jdir);
  } catch {
    return report;
  }

  const recordFiles = entries.filter((f) => f.endsWith(".json"));
  for (const recordFile of recordFiles) {
    const recordPath = path.join(jdir, recordFile);
    const fallbackId = recordFile.slice(0, -".json".length);

    let record: { id?: unknown; target?: unknown };
    try {
      record = JSON.parse(fs.readFileSync(recordPath, "utf-8")) as { id?: unknown; target?: unknown };
    } catch {
      report.failed.push({
        transactionId: fallbackId,
        target: "",
        action: "failed",
        detail: "Corrupt journal record; left in place for inspection.",
      });
      continue;
    }

    const txId = typeof record.id === "string" ? record.id : fallbackId;
    const targetRel = typeof record.target === "string" ? record.target : "";
    const stagedPath = path.join(jdir, `${txId}.new`);
    const backupPath = path.join(jdir, `${txId}.bak`);
    const stagedExists = fs.existsSync(stagedPath);

    let safeTarget: string | undefined;
    if (targetRel !== "") {
      try {
        safeTarget = assertPathInside(projectDir, targetRel, "Journal target");
      } catch {
        safeTarget = undefined;
      }
    }
    if (safeTarget === undefined) {
      removeFileQuietly(stagedPath);
      removeFileQuietly(backupPath);
      removeFileQuietly(recordPath);
      report.recovered.push({
        transactionId: txId,
        target: targetRel,
        action: "cleaned",
        detail: "Discarded a journal record with a missing or out-of-project target.",
      });
      continue;
    }

    try {
      if (!stagedExists) {
        // The rename already happened (or there was nothing staged); just clean up.
        removeFileQuietly(backupPath);
        removeFileQuietly(recordPath);
        report.recovered.push({
          transactionId: txId,
          target: targetRel,
          action: "cleaned",
          detail: "Write had already completed; removed a stale journal entry.",
        });
        continue;
      }

      const targetExists = fs.existsSync(safeTarget);
      const targetContent = targetExists ? fs.readFileSync(safeTarget, "utf-8") : undefined;
      const backupContent = fs.existsSync(backupPath) ? fs.readFileSync(backupPath, "utf-8") : undefined;

      // Complete the interrupted save only when the target is provably the
      // pre-image we recorded. Otherwise keep the newer content and roll back.
      const targetUnchanged = backupContent !== undefined
        ? targetContent === backupContent
        : targetContent === undefined;

      if (targetUnchanged) {
        fs.mkdirSync(path.dirname(safeTarget), { recursive: true });
        fs.renameSync(stagedPath, safeTarget);
        removeFileQuietly(backupPath);
        removeFileQuietly(recordPath);
        report.recovered.push({
          transactionId: txId,
          target: targetRel,
          action: "rolled-forward",
          detail: "Completed an interrupted save.",
        });
      } else {
        removeFileQuietly(stagedPath);
        removeFileQuietly(backupPath);
        removeFileQuietly(recordPath);
        report.recovered.push({
          transactionId: txId,
          target: targetRel,
          action: "rolled-back",
          detail: "Target changed since the interrupted save; kept the newer content.",
        });
      }
    } catch (err) {
      report.failed.push({
        transactionId: txId,
        target: targetRel,
        action: "failed",
        detail: String(err),
      });
    }
  }

  sweepJournalOrphans(jdir, report.recovered);
  return report;
}

// ---------------------------------------------------------------------------
// Quick-fix application (GAP-DIAG-02)
// Applies a validated CodeAction to a project file through the crash-safe
// journal, returning byte-exact inverse edits so the change can be undone.
// ---------------------------------------------------------------------------

export interface ApplyFixOptions {
  projectDir: string;
  /** Project-relative (or absolute, if inside the project) path to the target file. */
  uri: string;
  action: CodeAction;
  /** Current document version, when known; enables stale-version rejection. */
  documentVersion?: number;
}

export type ApplyFixResult =
  | {
      ok: true;
      uri: string;
      transactionId: string;
      before: string;
      after: string;
      inverse: TextEdit[];
    }
  | { ok: false; reason: string; message: string };

function resolveFixTarget(projectDir: string, uri: string): string {
  const candidate = path.isAbsolute(uri) ? uri : path.join(projectDir, uri);
  return assertPathInside(projectDir, candidate, "Fix target");
}

/** Apply a CodeAction to a project file, persisting it atomically. */
export function applyFix(options: ApplyFixOptions): ApplyFixResult {
  const { projectDir, uri, action } = options;
  let target: string;
  try {
    target = resolveFixTarget(projectDir, uri);
  } catch (err) {
    return { ok: false, reason: "invalid-target", message: String(err) };
  }
  if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
    return { ok: false, reason: "missing-file", message: `File not found: ${uri}` };
  }

  const before = fs.readFileSync(target, "utf-8");
  const ctx: ApplyContext = { textHash: computeTextHash(before) };
  if (options.documentVersion !== undefined) ctx.documentVersion = options.documentVersion;
  // Scope the action to this file: an edit that targets another document must
  // not be written into this buffer.
  ctx.uri = uri;

  const result = applyCodeAction(action, before, ctx);
  if (!result.ok) {
    return { ok: false, reason: result.reason, message: result.message };
  }
  if (result.text === before) {
    return { ok: false, reason: "no-change", message: "Fix produced no change." };
  }

  const transactionId = writeFileTransactional(projectDir, target, result.text);
  return { ok: true, uri, transactionId, before, after: result.text, inverse: result.inverse };
}

/** Undo a previously applied fix by replaying its inverse edits. */
export function undoFix(projectDir: string, uri: string, inverse: TextEdit[]): ApplyFixResult {
  let target: string;
  try {
    target = resolveFixTarget(projectDir, uri);
  } catch (err) {
    return { ok: false, reason: "invalid-target", message: String(err) };
  }
  if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
    return { ok: false, reason: "missing-file", message: `File not found: ${uri}` };
  }

  const before = fs.readFileSync(target, "utf-8");
  const result = applyUndoEdits(inverse, before);
  if (!result.ok) {
    return { ok: false, reason: result.reason, message: result.message };
  }
  if (result.text === before) {
    return { ok: false, reason: "no-change", message: "Undo produced no change." };
  }

  const transactionId = writeFileTransactional(projectDir, target, result.text);
  return { ok: true, uri, transactionId, before, after: result.text, inverse: result.inverse };
}


const HTML_ESCAPE_TEST = /[&<>"']/;
const HTML_ESCAPE_RE = /[&<>"']/g;
const HTML_ESCAPE_MAP: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

export function escapeHtml(str: string): string {
  // Fast path: most attribute names/tags/ids contain nothing to escape, so skip
  // the replace entirely. Otherwise a single scan replaces all five classes,
  // instead of five sequential full-string passes.
  if (!HTML_ESCAPE_TEST.test(str)) return str;
  return str.replace(HTML_ESCAPE_RE, (ch) => HTML_ESCAPE_MAP[ch]);
}

/**
 * A JavaScript string literal for a value that is embedded in an inline
 * `<script>` block. HTML escaping is the wrong escaping there (the entities
 * are not decoded in script context), so the value is JSON-encoded and the
 * characters that could terminate the script block are escaped.
 */
export function jsStringLiteral(value: string): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026");
}

// Hoisted so they are not re-created on every node/attribute render.
const COMPONENT_TAG_RE = /^[A-Z][a-zA-Z0-9_]*$/;
const INTERPOLATION_RE = /\{([a-zA-Z0-9_.]+)\}/g;
const NOVA_VAR_RE = /^[a-zA-Z_$][a-zA-Z0-9_$]*(\.[a-zA-Z_$][a-zA-Z0-9_$]*)*$/;
const ATTR_NAME_RE = /^[a-zA-Z][a-zA-Z0-9-]*$/;
const CSS_PROP_NAME_RE = /^[a-z][a-z0-9-]*$/;
const URL_ATTRIBUTES = new Set([
  "href", "src", "action", "formaction", "poster", "data", "background", "cite", "xlink:href", "codebase",
]);

/**
 * Merge the shared stores, the component props and the component state into
 * a single lookup scope for interpolation.
 *
 * The stores come first: they are the widest scope, so a prop or a local
 * state with the same name shadows the store.
 */
function mergeScope(
  props?: Record<string, string | number | boolean>,
  state?: Record<string, string | number | boolean>,
  stores?: Record<string, any>
): Record<string, any> {
  return { ...(stores || {}), ...(props || {}), ...(state || {}) };
}

/**
 * The initial value of every store.
 *
 * A store that loads keeps the shape a data source has - { loading, data,
 * error } - so the page can show a loading state, the data and an error
 * without a rebuild.
 */
export function initialStoreValues(stores?: Record<string, NovaStoreSpec>): Record<string, any> {
  const out: Record<string, any> = Object.create(null);
  if (!stores) return out;
  for (const [name, store] of Object.entries(stores)) {
    if (!store || typeof store !== "object") continue;
    if (typeof store.load === "string" && store.load.trim() !== "") {
      out[name] = { loading: true, data: null, error: null };
    } else {
      out[name] = store.value === undefined ? null : store.value;
    }
  }
  return out;
}

/** The URLs the stores load from, in the shape the runtime's data layer uses. */
export function initialStoreLoads(stores?: Record<string, NovaStoreSpec>): Record<string, string> {
  const out: Record<string, string> = Object.create(null);
  if (!stores) return out;
  for (const [name, store] of Object.entries(stores)) {
    if (!store || typeof store !== "object") continue;
    if (typeof store.load === "string" && store.load.trim() !== "") {
      out[name] = store.load;
    }
  }
  return out;
}

/**
 * Validates a theme token value before it is interpolated into a raw-text <style> block.
 * Strips characters that could terminate the style element or inject declarations.
 */
export function sanitizeThemeValue(val: unknown, fallback: string): string {
  const str = String(val ?? "").trim();
  if (!str) return fallback;
  const clean = str.replace(/[<>{};]/g, "").replace(/\/\*/g, "").trim();
  return clean || fallback;
}

export function sanitizeCssValue(val: string | number): string {
  const str = String(val).trim();
  // Neutralize javascript:, expression(), or dangerous data:/vbscript: URIs in CSS
  if (
    /javascript\s*:/i.test(str) ||
    /expression\s*\(/i.test(str) ||
    /url\s*\(\s*['"]?(?:data|javascript|vbscript):/i.test(str)
  ) {
    return "inherit";
  }
  // Disallow quotes, semicolons, curlies, and tags in CSS values to prevent declaration breakouts
  const sanitized = str.replace(/[;"'{}<>]/g, "");
  return escapeHtml(sanitized);
}

export function sanitizeCssPropertyName(propName: string): string | null {
  // Nova's structured style keys use underscores for multi-word properties
  // (`style_font_size` — the form the language layer's quick fix generates),
  // so underscores are translated to the CSS hyphen before validating.
  const kebab = propName
    .replace(/_/g, "-")
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .toLowerCase()
    .trim();
  // Strict CSS property name grammar: only lowercase letters, digits, and hyphens
  if (!CSS_PROP_NAME_RE.test(kebab)) {
    return null; // Reject malicious injection attempts
  }
  return kebab;
}

/**
 * Responsive breakpoint style keys. A style key of the form `<breakpoint>_<property>`
 * (e.g. `md_padding`, `sm_font-size`) is a per-breakpoint override, compiled into CSS
 * `@media` rules instead of an inline style. Breakpoints are mobile-first: `xs` targets
 * narrow viewports, larger breakpoints override upward.
 */
export const RESPONSIVE_BREAKPOINTS = ["xs", "sm", "md", "lg", "xl", "2xl"] as const;
export type ResponsiveBreakpoint = (typeof RESPONSIVE_BREAKPOINTS)[number];
const RESPONSIVE_BREAKPOINT_SET = new Set<string>(RESPONSIVE_BREAKPOINTS);
const RESPONSIVE_MEDIA: Record<string, string> = {
  xs: "(max-width: 639px)",
  sm: "(min-width: 640px)",
  md: "(min-width: 768px)",
  lg: "(min-width: 1024px)",
  xl: "(min-width: 1280px)",
  "2xl": "(min-width: 1536px)",
};

/** Split a style key into a breakpoint + CSS property when it is a responsive override. */
export function splitResponsiveStyleKey(
  key: string
): { breakpoint: ResponsiveBreakpoint; property: string } | null {
  const idx = key.indexOf("_");
  if (idx <= 0) return null;
  const bp = key.slice(0, idx).toLowerCase();
  const property = key.slice(idx + 1);
  if (!property || !RESPONSIVE_BREAKPOINT_SET.has(bp)) return null;
  return { breakpoint: bp as ResponsiveBreakpoint, property };
}

function safeResponsiveSelector(id: string): string {
  return id.replace(/[^A-Za-z0-9_-]/g, "-") || "node";
}

export function sanitizeAttributeName(attrName: string): string | null {
  const trimmed = attrName.trim();
  // Valid HTML attribute name: starts with letter, only alphanumeric and dashes
  if (!ATTR_NAME_RE.test(trimmed)) {
    return null;
  }
  // Block any on* inline event handler names
  if (trimmed.toLowerCase().startsWith("on")) {
    return null;
  }
  return trimmed;
}

export function sanitizeAttributeValue(attrName: string, val: string | number | boolean): string {
  const str = String(val);
  const lowerName = attrName.toLowerCase();

  // Strip inline JS event handlers if passed as attributes
  if (lowerName.startsWith("on")) {
    return "";
  }

  // Audit URL-bearing attributes: href, src, action, formaction, poster, data, background, cite, xlink:href, codebase
  if (URL_ATTRIBUTES.has(lowerName)) {
    // Normalize: strip whitespace and non-printable control chars, newlines, tabs
    const normalized = str.replace(/[\x00-\x1F\x7F\s]+/g, "").toLowerCase();
    if (
      normalized.startsWith("javascript:") ||
      normalized.startsWith("vbscript:") ||
      normalized.startsWith("file:") ||
      // Allow raster data: images, but never data:image/svg+xml: SVG can carry <script>
      // and execute when used as an iframe/object/embed source.
      (normalized.startsWith("data:") &&
        (!normalized.startsWith("data:image/") || normalized.startsWith("data:image/svg")))
    ) {
      return "#";
    }
  }

  return escapeHtml(str);
}

export function assertPathInside(baseDir: string, targetPath: string, label: string): string {
  const baseReal = fs.existsSync(baseDir) ? fs.realpathSync(baseDir) : path.resolve(baseDir);
  const resolved = path.resolve(baseReal, targetPath);

  // Resolve real path of target if it exists, or trace through nearest existing ancestor
  let targetReal = resolved;
  if (fs.existsSync(resolved)) {
    targetReal = fs.realpathSync(resolved);
  } else {
    // Walk up until we find an existing parent directory and resolve its realpath
    let curr = path.dirname(resolved);
    const trailingParts: string[] = [path.basename(resolved)];
    while (!fs.existsSync(curr) && curr !== path.dirname(curr)) {
      trailingParts.unshift(path.basename(curr));
      curr = path.dirname(curr);
    }
    if (fs.existsSync(curr)) {
      const realParent = fs.realpathSync(curr);
      targetReal = path.resolve(realParent, ...trailingParts);
    }
  }

  const rel = path.relative(baseReal, targetReal);
  if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error(`Security violation: ${label} '${targetPath}' escapes root directory '${baseDir}'`);
  }
  return targetReal;
}

const CASE_INSENSITIVE_FS = process.platform === "win32" || process.platform === "darwin";

// True when two paths resolve to the same file, accounting for filesystem case sensitivity.
export function pathsReferToSameFile(a: string, b: string): boolean {
  try {
    const ra = path.resolve(a);
    const rb = path.resolve(b);
    return CASE_INSENSITIVE_FS ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
  } catch {
    return false;
  }
}

export function findNovaFiles(dir: string, baseDir: string, collected: string[] = []): string[] {
  if (!fs.existsSync(dir)) return collected;
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === "dist" || entry.name === ".git") {
        continue;
      }
      findNovaFiles(fullPath, baseDir, collected);
    } else if (entry.isFile() && entry.name.endsWith(".nv")) {
      const safePath = assertPathInside(baseDir, fullPath, "Source file");
      collected.push(safePath);
    }
  }
  return collected;
}

/**
 * The file a route's markup is split into (F-07): `routes/<name>.<hash>.html`,
 * content-hashed so a changed route is a new file and the old one stays
 * cacheable. Two routes that slug to the same name never collide.
 */
export function routeFragmentPath(route: string, html: string, used: Set<string>): string {
  const base =
    route === "/" || route === ""
      ? "index"
      : route
          .replace(/[^a-zA-Z0-9]+/g, "-")
          .replace(/^-+|-+$/g, "")
          .toLowerCase() || "route";
  let slug = base;
  let n = 2;
  while (used.has(slug)) slug = `${base}-${n++}`;
  used.add(slug);
  const hash8 = crypto.createHash("sha256").update(html).digest("hex").slice(0, 8);
  return `routes/${slug}.${hash8}.html`;
}

// ---------------------------------------------------------------------------
// The build manifest (F-08)
// ---------------------------------------------------------------------------
// Every file a build emits, with its content hash. The deploy reads it to
// know what it is uploading, and to skip the chunks that did not change.

/** The name of the build manifest in an output directory. */
export const NOVA_BUILD_MANIFEST_FILE = "nova.manifest.json";

export type BuildFileKind = "entry" | "runtime" | "route" | "asset" | "file";

export interface BuildManifestFile {
  /** The output-relative path, with forward slashes. */
  path: string;
  /** The SHA-256 of the content, hex. */
  hash: string;
  bytes: number;
  kind: BuildFileKind;
}

export interface BuildManifest {
  version: number;
  /** The output-relative path of the page to serve. */
  entry: string;
  files: BuildManifestFile[];
}

function buildFileKindOf(relativePath: string): BuildFileKind {
  const normalized = relativePath.replace(/\\/g, "/");
  if (normalized === "index.html") return "entry";
  if (/^routes\/[^/]+\.html$/.test(normalized)) return "route";
  if (/^nova\.[0-9a-f]{8}\.js$/.test(normalized)) return "runtime";
  if (/^(assets|images|videos)\//.test(normalized)) return "asset";
  return "file";
}

/**
 * The build manifest of an output directory: every emitted file, hashed.
 * The manifest itself is not in it. Missing files are skipped: a manifest
 * that lies is worse than a short one, and the deploy verifies what it reads.
 */
export function writeBuildManifest(targetOut: string): BuildManifest | undefined {
  if (!fs.existsSync(targetOut)) return undefined;
  const files: BuildManifestFile[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!entry.isFile()) continue;
      const relative = path.relative(targetOut, full).replace(/\\/g, "/");
      if (relative === NOVA_BUILD_MANIFEST_FILE) continue;
      const buf = fs.readFileSync(full);
      files.push({
        path: relative,
        hash: crypto.createHash("sha256").update(buf).digest("hex"),
        bytes: buf.byteLength,
        kind: buildFileKindOf(relative),
      });
    }
  };
  walk(targetOut);
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const manifest: BuildManifest = { version: 1, entry: "index.html", files };
  fs.writeFileSync(path.join(targetOut, NOVA_BUILD_MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`, "utf-8");
  return manifest;
}

/** The build manifest of an output directory, when there is one. */
export function readBuildManifest(targetOut: string): BuildManifest | undefined {
  const file = path.join(targetOut, NOVA_BUILD_MANIFEST_FILE);
  if (!fs.existsSync(file)) return undefined;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf-8")) as BuildManifest;
    if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.files)) return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}

/**
 * The names an export generates. Only these are ever pruned: a user file in
 * the output directory (robots.txt, CNAME) is never the build's to delete.
 */
const NOVA_GENERATED_ARTIFACT_RE = /^(?:index\.html|nova\.[0-9a-f]{8}\.js|routes\/[^/]+\.[0-9a-f]{8}\.html|assets\/.+)$/;

/**
 * F-08: the artifact directory is managed. Files the previous manifest listed,
 * that this build did not emit, and that carry a generated name (an old hashed
 * route fragment, runtime chunk, or asset) are stale and are removed - with
 * the directories that only held them. Returns the removed paths.
 */
function pruneStaleBuildFiles(
  targetOut: string,
  previous: BuildManifest | undefined,
  emitted: Iterable<string>
): string[] {
  if (!previous) return [];
  const root = path.resolve(targetOut);
  const keep = new Set(emitted);
  const removed: string[] = [];
  const emptiedDirs = new Set<string>();
  for (const file of previous.files) {
    if (keep.has(file.path) || !NOVA_GENERATED_ARTIFACT_RE.test(file.path)) continue;
    const abs = path.resolve(root, file.path);
    if (!abs.startsWith(`${root}${path.sep}`)) continue;
    try {
      fs.unlinkSync(abs);
      removed.push(file.path);
      emptiedDirs.add(path.dirname(abs));
    } catch {
      // A file already gone is already pruned.
    }
  }
  for (const dir of [...emptiedDirs].sort((a, b) => b.length - a.length)) {
    let current = dir;
    while (current !== root && current.startsWith(`${root}${path.sep}`)) {
      try {
        if (fs.readdirSync(current).length > 0) break;
        fs.rmdirSync(current);
      } catch {
        break;
      }
      current = path.dirname(current);
    }
  }
  return removed;
}

/**
 * The files of two build manifests that differ: a path that is new, or whose
 * hash changed. This is what an incremental upload needs.
 */export function diffBuildManifests(
  previous: BuildManifest | undefined,
  current: BuildManifest | undefined
): { changed: string[]; unchanged: number } {
  if (current === undefined) return { changed: [], unchanged: 0 };
  const previousHashes = new Map<string, string>();
  for (const file of previous?.files ?? []) previousHashes.set(file.path, file.hash);
  const changed: string[] = [];
  let unchanged = 0;
  for (const file of current.files) {
    if (previousHashes.get(file.path) === file.hash) unchanged++;
    else changed.push(file.path);
  }
  return { changed, unchanged };
}

// ---------------------------------------------------------------------------
// F-10: incremental static generation (the ISR cache)
// ---------------------------------------------------------------------------

/** The project's exports cache, under `.nova/cache/export/`. */
export const NOVA_ISR_CACHE_DIR = path.join(".nova", "cache", "export");
/** Files skipped when keying the cache (cache itself, deps, output dirs). */
const ISR_EXCLUDED_DIRS = new Set([
  "node_modules",
  ".nova",
  "dist",
  ".git",
  "build",
  ".build",
  ".next",
]);

/**
 * The fingerprint of everything a static export depends on: content hashes of
 * all project source files (skipping caches, dependencies and output dirs).
 * A change in any of them is a cache miss.
 */
export function exportIsrKey(projectDir: string): string {
  const hash = crypto.createHash("sha256");
  const files: string[] = [];
  const walk = (dir: string): void => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".") && dir === projectDir) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (ISR_EXCLUDED_DIRS.has(entry.name)) continue;
        walk(full);
        continue;
      }
      if (!entry.isFile()) continue;
      files.push(full);
    }
  };
  walk(projectDir);
  files.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const inputs: string[] = [];
  for (const file of files) {
    const rel = path.relative(projectDir, file).replace(/\\/g, "/");
    let stat: fs.Stats;
    try {
      stat = fs.statSync(file);
    } catch {
      inputs.push(`${rel}:unreadable`);
      continue;
    }
    // Sources get a content hash; big binary assets get size + mtime, which
    // is far cheaper and just as reliable for a build key.
    if (stat.size > 512 * 1024) {
      inputs.push(`${rel}:${stat.size}:${Math.floor(stat.mtimeMs)}`);
    } else {
      let content: string;
      try {
        content = fs.readFileSync(file).toString("utf-8");
      } catch {
        inputs.push(`${rel}:${stat.size}:${Math.floor(stat.mtimeMs)}`);
        continue;
      }
      inputs.push(`${rel}:${crypto.createHash("sha256").update(content).digest("hex")}`);
    }
  }
  hash.update(inputs.join("\n"));
  // Plugin manifests live under node_modules, which the walk skips, but their
  // declarative components shape the export: include them in the cache key.
  let pluginPackages: string[] = [];
  try {
    const project = JSON.parse(fs.readFileSync(path.join(projectDir, "nova.project.json"), "utf-8"));
    if (project && typeof project === "object" && project.packages && typeof project.packages === "object") {
      pluginPackages = Object.keys(project.packages);
    }
  } catch {}
  hash.update(`plugins:${discoverPluginComponents(projectDir, pluginPackages).fingerprint}`);
  return hash.digest("hex");
}

/**
 * A previous export's ISR cache record: its key and the file list it stored.
 * The cache is content-correct: `files.json` was captured after the export
 * finished, so replaying it reproduces that artifact exactly.
 */
interface IsrCacheRecord {
  key: string;
  dir: string;
  files: string[];
  split: boolean;
  at: number;
  /** F-10 v3: the record dir's per-route fragment inputs file, when stored. */
  fragmentsFile?: string;
}
interface IsrCacheMeta extends IsrCacheRecord {
  version: 1;
}

function isrCacheMetaPath(projectDir: string): string {
  return path.join(projectDir, NOVA_ISR_CACHE_DIR, "cache.json");
}

function readIsrCacheMeta(projectDir: string): IsrCacheMeta | undefined {
  try {
    const parsed = JSON.parse(fs.readFileSync(isrCacheMetaPath(projectDir), "utf-8")) as IsrCacheMeta;
    if (
      parsed &&
      parsed.version === 1 &&
      typeof parsed.key === "string" &&
      typeof parsed.dir === "string" &&
      Array.isArray(parsed.files)
    ) {
      return parsed;
    }
  } catch {
    // Missing or malformed cache: a full rebuild.
  }
  return undefined;
}

/** The persisted shape of one route fragment in the cache. */
type IsrFragmentEntries = Record<
  string,
  { key: string; html: string; reused?: boolean }
>;

/**
 * F-10 v3: reads the previous record's per-route fragment inputs so a
 * rebuild can reuse fragments whose input key is unchanged (their render is
 * skipped). A missing or malformed file means full renders, never an error.
 */
function readIsrFragments(projectDir: string, record: IsrCacheRecord): IsrFragmentEntries {
  if (!record.fragmentsFile) return {};
  try {
    const raw = path.join(projectDir, NOVA_ISR_CACHE_DIR, record.dir, record.fragmentsFile);
    return JSON.parse(fs.readFileSync(raw, "utf-8")) as IsrFragmentEntries;
  } catch {
    return {};
  }
}

/** Replays a cached export into the output directory. Returns the file count. */
async function replayIsrCache(
  projectDir: string,
  record: IsrCacheRecord,
  targetOut: string
): Promise<number> {
  const cacheDir = path.join(projectDir, NOVA_ISR_CACHE_DIR, record.dir);
  for (const rel of record.files) {
    const from = path.join(cacheDir, rel);
    const to = path.join(targetOut, rel);
    if (!path.resolve(to).startsWith(path.resolve(targetOut) + path.sep)) continue;
    await fs.promises.mkdir(path.dirname(to), { recursive: true });
    await fs.promises.copyFile(from, to);
  }
  return record.files.length;
}

/** Stores a finished export in the ISR cache (replacing older records). */
async function primeIsrCache(
  projectDir: string,
  targetOut: string,
  options: { key: string; split: boolean; fragments?: Record<string, { key: string; html: string; reused?: boolean }> }
): Promise<void> {
  const cacheRoot = path.join(projectDir, NOVA_ISR_CACHE_DIR);
  const cacheDir = path.join(cacheRoot, options.key.slice(0, 16));
  // One artifact is kept: older keys' records are dropped before replay.
  try {
    for (const entry of fs.readdirSync(cacheRoot, { withFileTypes: true })) {
      if (entry.name === options.key.slice(0, 16) || entry.name === "cache.json") continue;
      await fs.promises.rm(path.join(cacheRoot, entry.name), { recursive: true, force: true });
    }
  } catch {}
  await fs.promises.mkdir(cacheDir, { recursive: true });
  const files: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      const rel = path.relative(targetOut, full).replace(/\\/g, "/");
      files.push(rel);
    }
  };
  walk(targetOut);
  for (const rel of files) {
    const from = path.join(targetOut, rel);
    const to = path.join(cacheDir, rel);
    await fs.promises.mkdir(path.dirname(to), { recursive: true });
    await fs.promises.copyFile(from, to);
  }
  const record: IsrCacheMeta & { fragmentsFile?: string } = {
    version: 1,
    key: options.key,
    dir: options.key.slice(0, 16),
    split: options.split,
    at: Date.now(),
    files,
  };
  if (options.fragments && Object.keys(options.fragments).length > 0) {
    // The per-route fragment inputs ride next to the artifact (F-10 v3):
    // the next rebuild reuses whichever fragments their key still matches.
    const fragmentsFile = "fragments.json";
    await fs.promises.writeFile(
      path.join(cacheDir, fragmentsFile),
      `${JSON.stringify(options.fragments, null, 2)}\n`,
      "utf-8"
    );
    record.fragmentsFile = fragmentsFile;
  }
  await fs.promises.writeFile(
    isrCacheMetaPath(projectDir),
    `${JSON.stringify(record, null, 2)}\n`,
    "utf-8"
  );
}

/**
 * F-10: incremental static regeneration — a production server for a static
 * export. It serves the exported files with immutable-friendly caching, and
 * when `revalidate` seconds have passed since a route file was written it
 * serves that file immediately and fires `onStale` for the background
 * rebuild (stale-while-revalidate: the visitor never waits).
 */
export interface ProdRevalidateRoute {
  /** A route pattern: a plain prefix ("/blog/") or a glob with "*" ("/posts/*"). */
  pattern: string;
  /** The revalidation window in seconds. */
  revalidate: number;
}

export class ProdServer {
  private server: http.Server | null = null;
  private readonly staleChecked = new Set<string>();
  private refreshing = false;
  private readonly routeRules: { re: RegExp; revalidate: number; pattern: string }[];
  // F-11 v3: the streaming SSR routes and their coalesced in-flight renders.
  private readonly ssrRules: {
    re: RegExp;
    pattern: string;
    render: (urlPath: string) => Promise<string>;
    stream?: (urlPath: string) => AsyncIterable<string>;
  }[];
  private readonly ssrRunning = new Map<string, Promise<string>>();

  constructor(
    private readonly root: string,
    private readonly options: {
      revalidate?: number;
      routes?: ProdRevalidateRoute[];
      onStale?: (relativePath: string) => void;
      silent?: boolean;
      ssrRoutes?: Array<{
        /* A route pattern as above ("", "/x", "/posts/*"). */
        pattern: string;
        /* Computes the page HTML at request time. */
        render: (urlPath: string) => Promise<string>;
        /* F-11 v4: out-of-order streaming - chunks flow as they render. */
        stream?: (urlPath: string) => AsyncIterable<string>;
      }>;
    } = {}
  ) {
    // F-10 v2: per-route revalidation windows. The longest matching pattern
    // wins; everything else uses the site-wide default.
    this.routeRules = (options.routes ?? [])
      .filter((route) => typeof route.pattern === "string" && route.pattern.length > 0)
      .map((route) => {
        // Patterns are route-style ("/blog/") but match the stored relative
        // path ("blog/index.html"), so the leading slash never counts.
        const pattern = route.pattern.replace(/^\/+/, "");
        const source = pattern
          .split("*")
          .map((part) => part.replace(/[.+^${}()|[\]\\?]/g, "\\$&"))
          .join("[\\s\\S]*");
        return { re: new RegExp(`^${source}(.*)?$`), revalidate: Math.max(0, Number(route.revalidate) || 0), pattern: route.pattern };
      });
    // F-11 v3: SSR routes match the request URL path directly (so "/" is
    // expressible). These pages are computed at request time, never cached
    // on disk, and streamed to the visitor in chunks.
    this.ssrRules = (options.ssrRoutes ?? []).map((route) => {
      const pattern = route.pattern.replace(/^\/+/, "");
      const source = pattern
        .split("*")
        .map((part) => part.replace(/[.+^${}()|[\]\\?]/g, "\\$&"))
        .join("[\\s\\S]*");
      return { re: new RegExp(`^${source}(.*)?$`), pattern: route.pattern, render: route.render, stream: route.stream };
    });
  }

  /** The SSR rule matching a request URL path, or null. */
  private ssrRuleFor(urlPath: string): {
    pattern: string;
    render: (urlPath: string) => Promise<string>;
    stream?: (urlPath: string) => AsyncIterable<string>;
  } | null {
    const bare = (urlPath.replace(/^\/+/, "")).replace(/\/+$/, "");
    let best: {
      pattern: string;
      render: (urlPath: string) => Promise<string>;
      stream?: (urlPath: string) => AsyncIterable<string>;
    } | null = null;
    let bestLen = -1;
    for (const rule of this.ssrRules) {
      if (rule.re.test(bare) && rule.pattern.length > bestLen) {
        bestLen = rule.pattern.length;
        best = { pattern: rule.pattern, render: rule.render, stream: rule.stream };
      }
    }
    return best;
  }

  /**
   * F-11 v3: compute and stream one SSR response. Concurrent requests to the
   * same path share one render single-flight coalescing; every completed
   * response streams its body in chunks so the page head reaches the
   * visitor while the rest is still being flushed, not whole-block.
   */
  private async serveSsr(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    urlPath: string,
    render: (urlPath: string) => Promise<string>,
    stream?: (urlPath: string) => AsyncIterable<string>
  ): Promise<void> {
    // F-11 v4: out-of-order streaming. The shell leaves as soon as it is
    // rendered; fragments flow as they finish. These responses are per
    // connection (chunks cannot be replayed to a second subscriber without
    // buffering the whole body), carry no etag (the body is never known up
    // front) and fail by destroying the connection mid-stream.
    if (stream) {
      const headers = {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "public, max-age=0",
        "X-Content-Type-Options": "nosniff",
      };
      if (req.method === "HEAD") {
        res.writeHead(200, headers);
        res.end();
        return;
      }
      let headSent = false;
      try {
        for await (const chunk of stream(urlPath)) {
          if (res.destroyed) return;
          if (!headSent) {
            res.writeHead(200, headers);
            res.flushHeaders();
            headSent = true;
          }
          await new Promise<void>((resolve) => {
            res.write(chunk, () => resolve());
          });
          // Yield so many concurrent streams interleave fairly.
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
        if (!headSent) res.writeHead(200, headers);
        res.end();
      } catch {
        if (headSent) res.destroy();
        else {
          res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("SSR render failed");
        }
      }
      return;
    }

    let beingRendered = this.ssrRunning.get(urlPath);
    if (!beingRendered) {
      beingRendered = render(urlPath).finally(() => {
        this.ssrRunning.delete(urlPath);
      });
      this.ssrRunning.set(urlPath, beingRendered);
    }
    let html: string;
    try {
      html = await beingRendered;
    } catch {
      if (!res.headersSent) {
        res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("SSR render failed");
      } else {
        res.end();
      }
      return;
    }
    const body = Buffer.from(html, "utf8");
    const etag = `"${crypto.createHash("sha256").update(body).digest("hex").slice(0, 16)}"`;
    if (req.headers["if-none-match"] === etag) {
      res.writeHead(304, { ETag: etag });
      res.end();
      return;
    }
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      ETag: etag,
      // Request-scoped: the next request must ask us again. The etag keeps
      // byte-identical reruns cheap for the browser cache.
      "Cache-Control": "public, max-age=0, must-revalidate",
      "X-Content-Type-Options": "nosniff",
    });
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    const CHUNK = 16 * 1024;
    res.flushHeaders();
    for (let offset = 0; offset < body.length; offset += CHUNK) {
      if (res.destroyed) return;
      const slice = body.subarray(offset, Math.min(offset + CHUNK, body.length));
      if (!slice.length) break;
      await new Promise<void>((resolve) => {
        res.write(slice, () => resolve());
      });
      // Let the event loop turn: the socket drains while the rest warms up.
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    res.end();
  }

  private ttlFor(rel: string): number {
    const fallback = Math.max(0, Number(this.options.revalidate ?? 0));
    let best = -1;
    let ttl = fallback;
    for (const rule of this.routeRules) {
      if (rule.re.test(rel) && rule.pattern.length > best) {
        best = rule.pattern.length;
        ttl = rule.revalidate;
      }
    }
    return ttl;
  }

  private mimeOf(rel: string): string {
    const ext = path.extname(rel).toLowerCase();
    if (ext === ".html" || ext === ".htm") return "text/html; charset=utf-8";
    if (ext === ".js" || ext === ".mjs") return "text/javascript; charset=utf-8";
    if (ext === ".css") return "text/css; charset=utf-8";
    if (ext === ".json") return "application/json; charset=utf-8";
    if (ext === ".png") return "image/png";
    if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
    if (ext === ".webp") return "image/webp";
    if (ext === ".avif") return "image/avif";
    if (ext === ".gif") return "image/gif";
    if (ext === ".svg") return "image/svg+xml";
    if (ext === ".webmanifest") return "application/manifest+json";
    if (ext === ".woff") return "font/woff";
    if (ext === ".woff2") return "font/woff2";
    if (ext === ".wasm") return "application/wasm";
    if (ext === ".glb") return "model/gltf-binary";
    if (ext === ".gltf") return "model/gltf+json";
    if (ext === ".ktx2") return "image/ktx2";
    if (ext === ".txt") return "text/plain; charset=utf-8";
    if (ext === ".xml") return "application/xml";
    return "application/octet-stream";
  }

  /** The absolute file a URI maps to, refusing traversal outside the root. */
  private resolveRequest(uri: string): string | null {
    let pathname: string;
    try {
      pathname = decodeURIComponent(uri.split("?")[0]);
    } catch {
      return null;
    }
    const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
    try {
      const abs = assertPathInside(this.root, path.join(this.root, rel), "Static file");
      if (path.relative(this.root, abs).startsWith("..")) return null;
      return abs;
    } catch {
      return null;
    }
  }

  /** Expires: a cached response is fresh for the route's revalidate seconds. */
  private isStale(rel: string): boolean {
    const ttl = this.ttlFor(rel);
    if (!(ttl > 0)) return false;
    if (this.staleChecked.has(rel)) return false;
    const abs = path.join(this.root, rel);
    if (!fs.existsSync(abs)) return false;
    const age = (Date.now() - fs.statSync(abs).mtimeMs) / 1000;
    if (age <= ttl) return false;
    // Check once per run: the rebuild decides how fresh the copy is.
    this.staleChecked.add(rel);
    return true;
  }

  private maybeRevalidate(rel: string): void {
    if (!this.isStale(rel) || !this.options.onStale) return;
    if (this.refreshing) return;
    this.refreshing = true;
    void Promise.resolve()
      .then(() => this.options.onStale?.(rel))
      .catch((err) => {
        if (!this.options.silent) console.error("[nova-serve]", err);
      })
      .finally(() => {
        this.refreshing = false;
        for (const seen of [...this.staleChecked]) {
          const abs = path.join(this.root, seen);
          if (!fs.existsSync(abs)) continue;
          const age = (Date.now() - fs.statSync(abs).mtimeMs) / 1000;
          if (age <= this.ttlFor(seen)) this.staleChecked.delete(seen);
        }
      });
  }

  public async start(port = 3000, host = "127.0.0.1"): Promise<number> {
    return new Promise((resolve, reject) => {
      this.server = http.createServer((req, res) => {
        if (req.method !== "GET" && req.method !== "HEAD") {
          res.writeHead(405, {
            Allow: "GET, HEAD",
            "Content-Type": "text/plain; charset=utf-8",
          });
          res.end("Method not allowed");
          return;
        }
        let rel = this.resolveRequest(req.url ?? "/");
        if (rel !== null && fs.existsSync(rel) && fs.statSync(rel).isDirectory()) {
          // A folder-style route maps to its index page.
          rel = path.join(rel, "index.html");
        }
        // F-11 v3: an SSR route is computed at request time and streamed.
        // SSR rules precede the filesystem: such a route answers even when
        // no artifact for it exists on disk. Absolute URL path first (not
        // the relative file path), so requests like /about?x=1 match too.
        const requestUrlPath = (req.url ?? "/").split(/[?#]/)[0];
        const ssrRule = this.ssrRuleFor(requestUrlPath);
        if (ssrRule) {
          void this.serveSsr(req, res, requestUrlPath, ssrRule.render, ssrRule.stream);
          return;
        }
        if (rel === null || !fs.existsSync(rel) || !fs.statSync(rel).isFile()) {
          res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("Not found");
          return;
        }
        // Everything that follows keys off the final file's relative path
        // (a folder-style route already resolved above): the revalidation
        // window, the MIME type and the freshness windows all agree.
        const respectedRel = path.relative(this.root, rel).replace(/\\/g, "/");
        // Stale-while-revalidate: the on-disk copy answers, the rebuild
        // happens behind it.
        this.maybeRevalidate(respectedRel);
        const stat = fs.statSync(rel);
        // F-11 v2: the response is a real stream - the first bytes (the page
        // head) reach the browser while the rest is still on the wire, so a
        // big page paints without waiting for the whole file.
        const etag = `"${crypto
          .createHash("sha256")
          .update(`${stat.size}:${stat.mtimeMs}:${rel}`)
          .digest("hex")
          .slice(0, 16)}"`;
        const routeTtl = this.ttlFor(respectedRel);
        if (req.headers["if-none-match"] === etag) {
          res.writeHead(304, { ETag: etag });
          res.end();
          return;
        }
        res.writeHead(200, {
          "Content-Type": this.mimeOf(respectedRel),
          "Content-Length": String(stat.size),
          ETag: etag,
          // The export is content-addressed (F-08); the route's revalidate
          // window decides freshness, not the cache's guess.
          "Cache-Control": `public, max-age=0, must-revalidate${
            routeTtl > 0 ? `, stale-while-revalidate=${routeTtl}` : ""
          }`,
          "X-Content-Type-Options": "nosniff",
        });
        if (req.method === "HEAD") {
          res.end();
          return;
        }
        const stream = fs.createReadStream(rel);
        stream.on("error", () => {
          if (!res.headersSent) res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("Read error");
        });
        stream.pipe(res);
      });
      this.server.on("error", reject);
      this.server.listen(port, host, () => {
        const address = this.server?.address();
        resolve(typeof address === "object" && address ? address.port : port);
      });
    });
  }

  public async stop(): Promise<void> {
    const server = this.server;
    this.server = null;
    if (!server) return;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

/**
 * The inline runtime of the page, as a chunk (F-07 + F-08): the reactivity
 * script and the action dispatcher become one cacheable `nova.<hash>.js`
 * file, referenced where the inline scripts were. The theme boot script and
 * the dev-only scripts stay inline.
 */
export function extractRuntimeChunk(html: string): { html: string; js: string } | null {
  const reactivity = /<script id="__nova_reactivity">([\s\S]*?)<\/script>/.exec(html);
  if (reactivity === null) return null;
  const actions = /<script id="__nova_actions">([\s\S]*?)<\/script>/.exec(html);
  const parts = [reactivity[1] ?? ""];
  if (actions !== null && (actions[1] ?? "").trim() !== "") parts.push(actions[1] ?? "");
  const js = parts.join("\n;\n") + "\n";
  const token = "\u0000NOVA_RUNTIME_CHUNK\u0000";
  let out = html.replace(reactivity[0], `<script src="${token}"></script>`);
  if (actions !== null) out = out.replace(actions[0], "");
  return { html: out, js };
}

/**
 * The local file references of a route fragment (F-07): the fragment is
 * served from `routes/`, so a relative reference would resolve one level
 * too deep. References to project files become root-absolute, and with
 * `optimizeAssets` they are content-hashed into `assets/` like the page's.
 */
export function rewriteFragmentAssetSources(
  html: string,
  projectDir: string,
  options: { optimizeAssets?: boolean; warnings?: string[] } = {}
): string {
  let out = html;
  const matches = Array.from(html.matchAll(/\ssrc="([^"]+)"/g));
  for (const m of matches) {
    const srcUrl = m[1];
    if (
      srcUrl.startsWith("http://") ||
      srcUrl.startsWith("https://") ||
      srcUrl.startsWith("//") ||
      srcUrl.startsWith("data:")
    ) {
      continue;
    }
    let localAsset: string;
    try {
      localAsset = assertPathInside(projectDir, srcUrl.startsWith("/") ? `.${srcUrl}` : srcUrl, "Asset source");
    } catch {
      continue;
    }
    if (!fs.existsSync(localAsset) || !fs.statSync(localAsset).isFile()) continue;
    const ext = path.extname(localAsset).toLowerCase();
    if (options.optimizeAssets === true && (ext === ".png" || ext === ".jpg" || ext === ".jpeg" || ext === ".webp")) {
      // The responsive ladder only runs over the page: a fragment image is
      // reported instead of silently left unoptimized.
      options.warnings?.push(
        `Image in a route fragment left unoptimized: '${srcUrl}' (the image ladder covers the page only).`
      );
    }
    if (options.optimizeAssets === true) {
      const buf = fs.readFileSync(localAsset);
      const hash8 = crypto.createHash("sha256").update(buf).digest("hex").slice(0, 8);
      const baseName = path.basename(localAsset, path.extname(localAsset));
      const hashed = `assets/${baseName}.${hash8}${path.extname(localAsset)}`;
      out = out.split(m[0]).join(` src="${hashed}"`);
    } else if (!srcUrl.startsWith("/")) {
      out = out.split(m[0]).join(` src="/${srcUrl}"`);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// F-55 v1: the declarative scene graph
// ---------------------------------------------------------------------------

/** One node of a declarative scene (a camera, a light or an object). */
export interface NovaSceneSpec {
  kind: "camera" | "light" | "object";
  [key: string]: unknown;
}

/** F-55 v3: one object track of a declarative scene timeline. */
export interface NovaSceneTrack {
  /** The `id` of the object node(s) the track drives. */
  object: string;
  /** Which transform the track writes. */
  channel: "pos" | "rot" | "scale";
  /** pos/scale are absolute vectors; rot is radians (authored as degrees). */
  mode: "point" | "unit" | "radian";
  /** Sorted keyframes, `t` in seconds. */
  keys: Array<{ t: number; v: number[] }>;
}

/** F-55 v3: a timed keyframe sequence over the scene's object transforms. */
export interface NovaSceneTimeline {
  name: string;
  /** Seconds; clamped to [0.05, 3600]. */
  duration: number;
  /** `restart` replays from 0, `pingpong` bounces, `none` holds the final pose. */
  loop: "restart" | "pingpong" | "none";
  /** Easing applied inside every key segment (authored `linear` default). */
  easing: string;
  /** Start playing as soon as the viewer wakes. */
  autostart: boolean;
  tracks: NovaSceneTrack[];
}

/** A compiled `scene3d` element: the graph JSON the scene viewer mounts on. */
export interface NovaSceneGraph {
  background?: string;
  nodes: NovaSceneSpec[];
  /** F-55 v3: timelines declared as `timeline` children of the scene3d. */
  timelines?: NovaSceneTimeline[];
}

/** Parses a vector attribute: "[x, y, z]", "x, y, z" or "x y z". */
export function sceneVector(value: unknown): number[] | undefined {
  if (typeof value !== "string") return undefined;
  const parts = value
    .trim()
    .replace(/^\[|\]$/g, "")
    .split(/[,\s]+/)
    .filter((part) => part.length > 0)
    .map((part) => Number(part));
  if (parts.length < 3 || parts.some((n) => !Number.isFinite(n))) return undefined;
  return parts.slice(0, 3);
}

function sceneNumber(value: unknown, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

/** The easings a scene timeline can use inside its key segments. */
export const TIMELINE_EASINGS = ["linear", "easeIn", "easeOut", "easeInOut"] as const;

/**
 * F-55 v3: one `track(object:..., channel:..., keys:...)` child of a
 * `timeline` element. Key groups are `t=x,y,z` joined by `;` (degrees for rot;
 * rot; a single numbers key means [v,v,v] for scale, and yaw for rot).
 */
export function parseSceneTrack(
  attrs: Record<string, unknown>,
  channel: "pos" | "rot" | "scale",
  timelineName: string
): NovaSceneTrack | undefined {
  if (typeof attrs.object !== "string" || !attrs.object.trim()) return undefined;
  if (typeof attrs.keys !== "string" || !attrs.keys.trim()) return undefined;
  const object = attrs.object.trim();
  const mode = channel === "rot" ? "radian" : "point";
  const keys: Array<{ t: number; v: number[] }> = [];
  for (const group of attrs.keys.split(";")) {
    const seg = group.trim();
    if (!seg) continue;
    const eq = seg.indexOf("=");
    if (eq <= 0) continue;
    const t = Number(seg.slice(0, eq).trim());
    const vecText = seg.slice(eq + 1).trim();
    const numbers = vecText
      .split(/[,\s]+/)
      .filter((p) => p.length > 0)
      .map(Number);
    let v: number[];
    if (channel === "scale" && numbers.length === 1 && Number.isFinite(numbers[0])) {
      v = [numbers[0], numbers[0], numbers[0]];
    } else if (channel === "rot" && numbers.length === 1 && Number.isFinite(numbers[0])) {
      v = [0, (numbers[0] * Math.PI) / 180, 0];
    } else if (numbers.length >= 3 && numbers.slice(0, 3).every(Number.isFinite)) {
      v = numbers.slice(0, 3);
      if (channel === "rot") v = v.map((deg) => (deg * Math.PI) / 180);
    } else {
      continue;
    }
    if (Number.isFinite(t) && t >= 0) keys.push({ t, v });
  }
  keys.sort((x, y) => x.t - y.t);
  if (keys.length === 0) return undefined;
  return { object, channel, mode, keys } satisfies NovaSceneTrack;
}

/**
 * Compiles a `scene3d` element and its `camera`/`light`/`object` children
 * into the scene JSON the shipped viewer island renders. Unrecognized
 * children are ignored (they render as the page's no-JS fallback instead).
 */
export function sceneGraphFromNode(
  node: Pick<ElementNode, "attributes" | "children">
): NovaSceneGraph {
  const graph: NovaSceneGraph = { nodes: [] };
  const background = node.attributes?.background;
  if (typeof background === "string" && background.trim()) {
    graph.background = background.trim();
  }
  for (const child of node.children ?? []) {
    if (typeof child === "string") continue;
    const a = child.attributes as Record<string, unknown>;
    if (child.tag === "camera") {
      const camera: NovaSceneSpec = { kind: "camera" };
      const pos = sceneVector(a.pos ?? a.position);
      if (pos) camera.pos = pos;
      const lookAt = sceneVector(a.lookAt);
      if (lookAt) camera.lookAt = lookAt;
      if (a.fov !== undefined) camera.fov = sceneNumber(a.fov, 60);
      graph.nodes.push(camera);
      continue;
    }
    if (child.tag === "light") {
      const kind = String(a.type ?? a.kind ?? "ambient").trim().toLowerCase();
      const allowed = ["ambient", "directional", "point", "spot"];
      const light: NovaSceneSpec = {
        kind: "light",
        type: allowed.includes(kind) ? kind : "ambient",
      };
      if (a.intensity !== undefined) light.intensity = sceneNumber(a.intensity, kind === "ambient" ? 0.8 : 1);
      if (typeof a.color === "string" && a.color.trim()) light.color = a.color.trim();
      const pos = sceneVector(a.pos ?? a.position);
      if (pos) light.pos = pos;
      graph.nodes.push(light);
      continue;
    }
    if (child.tag === "timeline") {
      // F-55 v3: a timed sequence of transform keyframes over the scene's
      // objects. Tracks are authored as `keys: "0=0,0,0,0; 1=0,1,0,0"` groups
      // (`t=wx,wy,wz`, degrees for rot), one element per object/channel.
      graph.timelines = graph.timelines ?? [];
      const name = typeof a.name === "string" && a.name.trim() ? a.name.trim() : `tl-${graph.timelines.length + 1}`;
      const rawEasing = String(a.easing ?? "linear");
      const timeline: NovaSceneTimeline = {
        name,
        duration: Math.min(3600, Math.max(0.05, sceneNumber(a.duration, 3))),
        loop: a.loop === "pingpong" || a.loop === "none" ? (a.loop as NovaSceneTimeline["loop"]) : "restart",
        easing: (TIMELINE_EASINGS as readonly string[]).includes(rawEasing) ? rawEasing : "linear",
        autostart: a.autostart !== undefined ? String(a.autostart).trim().toLowerCase() === "true" : false,
        tracks: [],
      };
      for (const trackNode of child.children ?? []) {
        if (typeof trackNode === "string") continue;
        const ta = trackNode.attributes as Record<string, unknown>;
        if (trackNode.tag === "track") {
          const channel = String(ta.channel ?? "pos").trim().toLowerCase();
          if (channel !== "pos" && channel !== "rot" && channel !== "scale") continue;
          const track = parseSceneTrack(
            ta,
            channel,
            name
          );
          if (track) timeline.tracks.push(track);
        }
      }
      graph.timelines!.push(timeline);      continue;
    }
    if (child.tag === "object") {
      const obj: NovaSceneSpec = { kind: "object" };      if (typeof a.model === "string" && a.model.trim()) {
        obj.model = a.model.trim();
      } else {
        const shape = String(a.shape ?? "box").trim().toLowerCase();
        const allowed = ["box", "sphere", "knot", "torus", "cylinder", "cone", "plane"];
        obj.shape = allowed.includes(shape) ? shape : "box";
      }
      const pos = sceneVector(a.pos ?? a.position);
      if (pos) obj.pos = pos;
      const rot = sceneVector(a.rot ?? a.rotation);
      if (rot) obj.rot = rot;
      const scale = sceneVector(a.scale);
      if (scale) obj.scale = scale;
      if (typeof a.color === "string" && a.color.trim()) obj.color = a.color.trim();
      if (a.spin !== undefined) obj.spin = sceneNumber(a.spin, 0);
      if (a.roughness !== undefined) obj.roughness = sceneNumber(a.roughness, 0.4);
      if (a.metalness !== undefined) obj.metalness = sceneNumber(a.metalness, 0.1);
      // F-55 v2: interactivity. An id labels the node (and reports it in the
      // scene events), onclick routes a click to the action dispatcher, and
      // anim declares one built-in looped motion (spin falls back to the
      // plain `spin` attribute when the shorthand is used without it).
      if (typeof a.id === "string" && a.id.trim()) obj.id = a.id.trim();
      if (typeof a.onclick === "string" && a.onclick.trim()) obj.onclick = a.onclick.trim();
      if (typeof a.hover === "boolean") obj.hover = a.hover;
      else if (a.hover !== undefined) obj.hover = String(a.hover).trim().toLowerCase() === "true";
      const anim = String(a.anim ?? a.animation ?? "")
        .trim()
        .toLowerCase();
      const animAllowed = ["spin", "bob", "pulse", "orbit"];
      if (animAllowed.includes(anim)) obj.anim = anim;
      if (a.speed !== undefined) obj.speed = sceneNumber(a.speed, 1);
      graph.nodes.push(obj);
      continue;
    }
  }
  return graph;
}

/**
 * The API contract of a project (F-25): the file the manifest points at,
 * read and checked. A broken contract is a configuration error, so it is
 * reported as a diagnostic and the project keeps its last good behavior.
 */
export function loadProjectContract(
  projectDir: string,
  contractPath: string | undefined,
  projectRevision = 1
): { contract?: NovaContract; diagnostics: Diagnostic[] } {
  if (contractPath === undefined || contractPath.trim() === "") return { diagnostics: [] };
  const diagnostics: Diagnostic[] = [];
  let absolute: string;
  try {
    absolute = assertPathInside(projectDir, path.resolve(projectDir, contractPath), "Contract");
  } catch (err) {
    diagnostics.push({
      id: "diag-contract-escape",
      code: DiagnosticCodes.PROJ_INVALID_CONFIG,
      severity: "error",
      impact: "blocking",
      recovery: "needs-user-action",
      origin: "nova-project-pipeline",
      title: "Invalid contract path",
      message: String(err),
      fingerprint: `fp:${DiagnosticCodes.PROJ_INVALID_CONFIG}:${contractPath}:escape`,
      projectRevision,
      primary: { uri: contractPath, start: 0, end: 0 },
    });
    return { diagnostics };
  }
  if (!fs.existsSync(absolute) || !fs.statSync(absolute).isFile()) {
    diagnostics.push({
      id: "diag-contract-missing",
      code: DiagnosticCodes.PROJ_INVALID_CONFIG,
      severity: "error",
      impact: "blocking",
      recovery: "needs-user-action",
      origin: "nova-project-pipeline",
      title: "Missing API contract",
      message: `The contract file '${contractPath}' does not exist.`,
      fingerprint: `fp:${DiagnosticCodes.PROJ_INVALID_CONFIG}:${contractPath}:missing`,
      projectRevision,
      primary: { uri: contractPath, start: 0, end: 0 },
    });
    return { diagnostics };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(absolute, "utf-8"));
  } catch {
    diagnostics.push({
      id: "diag-contract-syntax",
      code: DiagnosticCodes.PROJ_MALFORMED_FORMAT,
      severity: "error",
      impact: "blocking",
      recovery: "needs-user-action",
      origin: "nova-project-pipeline",
      title: "Malformed contract JSON",
      message: `Failed to parse '${contractPath}' as JSON.`,
      fingerprint: `fp:${DiagnosticCodes.PROJ_MALFORMED_FORMAT}:${contractPath}:syntax`,
      projectRevision,
      primary: { uri: contractPath, start: 0, end: 0 },
    });
    return { diagnostics };
  }
  const validated = validateNovaContract(raw, contractPath, projectRevision);
  diagnostics.push(...validated.diagnostics);
  return validated.contract === undefined
    ? { diagnostics }
    : { contract: validated.contract, diagnostics };
}

/**
 * The data sources of the project that the contract does not cover. A
 * response that is not in the contract is not checked, so the gap is
 * reported (F-19).
 */
export function collectUncoveredDataSources(
  contract: NovaContract | undefined,
  sources: readonly { url: string; uri: string }[]
): { url: string; uri: string }[] {
  if (contract === undefined) return [];
  const uncovered: { url: string; uri: string }[] = [];
  for (const source of sources) {
    // A `plugin:` data source goes through the plugin call endpoint, whose
    // coverage is the plugin's own sandboxed worker — not a project
    // endpoint, so the contract says nothing about it by design.
    if (source.url.startsWith("plugin:")) continue;
    if (matchContractEndpoint(contract, source.url, "GET") === undefined) {
      uncovered.push(source);
    }
  }
  return uncovered;
}

/**
 * The data sources that declare the plugin scheme but do not name a
 * `<package>.<operation>`: the recipe after "plugin:" has to carry one
 * separator, so the runtime's split can address the worker and the op.
 * An empty package name (leading separator) is refused for the same
 * reason — the call endpoint answers "package is required".
 */
export function collectPluginSourceDiagnostics(
  sources: readonly { url: string; uri: string }[]
): Diagnostic[] {
  const out: Diagnostic[] = [];
  for (const source of sources) {
    if (!source.url.startsWith("plugin:")) continue;
    const recipe = source.url.slice("plugin:".length);
    const separator = recipe.indexOf(".");
    const malformed =
      separator === -1 || separator === 0 || separator === recipe.length - 1;
    if (!malformed) continue;
    out.push({
      id: `diag-plugin-source-malformed-${source.uri}-${source.url}`,
      code: DiagnosticCodes.PROJ_INVALID_CONFIG,
      severity: "warning",
      impact: "advisory",
      recovery: "continue",
      origin: "nova-project-pipeline",
      title: "Plugin data source is malformed",
      message: `The data source '${source.url}' in '${source.uri}' does not name a '<package>.<operation>', so the runtime cannot call a plugin with it.`,
      fingerprint: `fp:${DiagnosticCodes.PROJ_INVALID_CONFIG}:plugin-source:${source.uri}:${source.url}`,
      projectRevision: 1,
      primary: { uri: source.uri, start: 0, end: 0 },
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// F-82 islands: the entry-year helpers shared by the dev preview (bundles land
// in the project asset store) and the export (bundles land in the artifact).
// ---------------------------------------------------------------------------

/** F-82 islands + F-84 stylesheet: module and CSS entry extensions. */
const ISLAND_ENTRY_EXTENSIONS = [".ts", ".tsx", ".js", ".jsx", ".mts", ".mjs", ".css"];

/** Minimal HTML-entity unescape for attribute values collected from HTML. */
export function unescapeHtmlAttribute(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

/** F-82/F-84 bundler marker attributes: island JS entries and CSS entries. */
const BUNDLED_SOURCE_ATTRS = ["data-nova-widget-src", "data-nova-css-src"] as const;

/** `data-nova-widget-src` / `data-nova-css-src` values collected from HTML. */
export function collectIslandEntries(
  html: string
): { raw: string; entry: string; attr: string; rawValue: string }[] {
  const pairs: { raw: string; entry: string; attr: string; rawValue: string }[] = [];
  const seen = new Set<string>();
  const pattern = new RegExp(
    `(${BUNDLED_SOURCE_ATTRS.join("|")})="([^"]*)"`,
    "g"
  );
  for (const m of html.matchAll(pattern)) {
    const entry = unescapeHtmlAttribute(m[2]).trim();
    if (!entry || seen.has(m[0])) continue;
    seen.add(m[0]);
    pairs.push({ raw: m[0], entry, attr: m[1], rawValue: m[2] });
  }
  return pairs;
}

/**
 * Resolve a widget entry against the project and refuse anything that escapes
 * it (absolute paths, "..", URLs) or has a non-module extension.
 */
export function resolveIslandEntry(projectDir: string, entry: string): string {
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(entry)) {
    throw new Error(`Island entry '${entry}' must be a project-relative path (not a URL).`);
  }
  if (entry.startsWith("/") || /^\.\.($|\/)/.test(entry) || entry.split("/").includes("..")) {
    throw new Error(`Island entry '${entry}' must stay inside the project.`);
  }
  if (!ISLAND_ENTRY_EXTENSIONS.includes(path.extname(entry).toLowerCase())) {
    throw new Error(`Island entry '${entry}' must be a TS/JS module.`);
  }
  const abs = path.resolve(projectDir, entry);
  const root = path.resolve(projectDir) + path.sep;
  if (!abs.startsWith(root)) {
    throw new Error(`Island entry '${entry}' must stay inside the project.`);
  }
  return abs;
}

/**
 * Bundle the `widget` (JS island) and `stylesheet` (CSS) entries an HTML page
 * references through the given callback and rewrite the attributes to the
 * bundled asset paths. `bundleEntry` receives an absolute entry path and
 * returns the content-addressed file name plus bytes.
 */
export async function rewriteIslandEntries(
  html: string,
  projectDir: string,
  bundleEntry: (entryAbs: string) => Promise<{ fileName: string; bytes: Uint8Array }>
): Promise<string> {
  let result = html;
  for (const { raw, entry, attr, rawValue } of collectIslandEntries(result)) {
    let bundled: { fileName: string; bytes: Uint8Array };
    try {
      bundled = await bundleEntry(resolveIslandEntry(projectDir, entry));
    } catch (err) {
      throw new Error(`Island '${entry}' could not be bundled: ${err instanceof Error ? err.message : String(err)}`);
    }
    const bundledAttr = `${attr}="assets/bundles/${bundled.fileName}"`;
    result = result.split(raw).join(bundledAttr);
    // A stylesheet also carries the visible <link href>: point it at the
    // bundled sheet, otherwise the page would 404 on the raw source path.
    if (attr === "data-nova-css-src") {
      result = result
        .split(`href="${rawValue}"`)
        .join(`href="assets/bundles/${bundled.fileName}"`);
    }
  }
  return result;
}

const __embeddedFnSourceCache = new Map<Function, string>();

/**
 * Embedded runtime helpers must not depend on who compiled them: a function
 * compiled by vitest from source and the same function compiled by tsc into
 * dist have different whitespace and brace shaping, which would make the
 * page bytes differ between the inline path and the worker path. Through
 * one deterministic esbuild pass, every environment embeds the same bytes.
 */
function canonicalEmbeddedFnSource(fn: Function): string {
  const cached = __embeddedFnSourceCache.get(fn);
  if (cached !== undefined) return cached;
  const { transformSync } = require("esbuild");
  let canonical: string;
  try {
    canonical = transformSync(fn.toString(), { loader: "js", minify: true, target: "es2020" }).code;
  } catch {
    canonical = fn.toString();
  }
  __embeddedFnSourceCache.set(fn, canonical);
  return canonical;
}
/**
 * F-54: the official model-viewer island Nova ships. It is written into the
 * project's `.nova/islands/` directory when a page uses a `model` element, so
 * the project's own esbuild resolution finds the project's installed `three`.
 * It deliberately depends on nothing Nova hosts: the viewer hosts whatever
 * Three.js version the project installed.
 */
const MODEL_VIEWER_ISLAND_SOURCE = `// Generated by Nova (F-54 v2): the official model viewer island.
// Hosts the installed Three.js inside a "model" element. Nova regenerates
// this file on every build that uses a model element.
import * as THREE from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";

export default function mount(api: {
  root: HTMLElement;
  props: {
    src?: string;
    background?: string;
    camera?: number[];
    fov?: number;
    controls?: boolean;
    autorotate?: number;
    spin?: boolean;
  };
}): void {
  var root: HTMLElement = api.root;
  var props = api.props || {};
  root.textContent = "";
  var width = root.clientWidth || 480;
  var height = root.clientHeight || 360;
  var renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.setSize(width, height);
  renderer.domElement.style.width = "100%";
  renderer.domElement.style.display = "block";
  root.appendChild(renderer.domElement);

  var scene = new THREE.Scene();
  if (props.background) {
    scene.background = new THREE.Color(String(props.background));
  }
  var fov = typeof props.fov === "number" && props.fov > 0 ? props.fov : 45;
  var camera = new THREE.PerspectiveCamera(fov, width / height, 0.1, 1000);
  var camPos = Array.isArray(props.camera) ? props.camera : [0, 1.5, 4];
  camera.position.set(Number(camPos[0]) || 0, Number(camPos[1]) || 0, Number(camPos[2]) || 0);
  camera.lookAt(0, 0, 0);

  scene.add(new THREE.HemisphereLight(0xffffff, 0x333344, 1.5));
  scene.add(new THREE.DirectionalLight(0xffffff, 0.8));

  // F-54 v2 viewer controls: drag to orbit, wheel to zoom, optional camera
  // auto-rotate. Without controls the model keeps its own spin so existing
  // pages keep rendering exactly as they did on v1.
  var controls = props.controls ? new OrbitControls(camera, renderer.domElement) : null;
  if (controls) {
    controls.target.set(0, 0, 0);
    controls.enableDamping = true;
    controls.dampingFactor = 0.08;
    if (typeof props.autorotate === "number" && props.autorotate > 0) {
      controls.autoRotate = true;
      controls.autoRotateSpeed = props.autorotate;
    }
  }

  var loader = new GLTFLoader();
  var model: THREE.Object3D | null = null;
  var spin = typeof props.spin === "boolean" ? props.spin : true;
  var raf = 0;
  var render = function (): void {
    if (controls) {
      controls.update();
    } else if (model && spin) {
      model.rotation.y += 0.012;
    }
    renderer.render(scene, camera);
    raf = requestAnimationFrame(render);
  };
  loader.load(
    String(props.src),
    function (gltf: { scene: THREE.Object3D }) {
      model = gltf.scene;
      scene.add(model);
    }
  );
  render();
}
`;

/** Write the shipped viewer into the project; returns its entry path. */
function shippedModelViewerEntry(projectDir: string): string {
  const dir = path.join(projectDir, ".nova", "islands");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "nova-model-viewer.ts");
  fs.writeFileSync(file, MODEL_VIEWER_ISLAND_SOURCE, "utf8");
  return file;
}

/** One bundle of the shipped viewer: resolved once per page. */
async function bundleShippedModelViewer(
  bundler: { bundle: (req: { kind: "bundle.entry"; entry: string; params: { format: "esm"; minify: boolean } }) => Promise<{ bytes: Uint8Array; hash: string }> },
  projectDir: string
): Promise<string> {
  const entry = shippedModelViewerEntry(projectDir);
  const output = await bundler.bundle({
    kind: "bundle.entry",
    entry,
    params: { format: "esm", minify: true },
  });
  const fileName = `nova-model-viewer-${output.hash.slice(0, 12)}.js`;
  importAsset(projectDir, fileName, output.bytes, { subdir: "bundles" });
  return fileName;
}

/**
 * F-54: turn every `data-nova-model-src` marker into a widget mount of the
 * shipped model-viewer island. The marker stays (it carries the alt text's
 * aria context for tests and future tooling); props.src becomes the page
 * URL of the model file.
 */
export function rewriteModelViewers(html: string, viewerBundleFile: string): string {
  return html.replace(/data-nova-model-src="([^"]*)"([^>]*)>/g, (_m, rawSrc: string, rest: string) => {
    const srcPath = unescapeHtmlAttribute(rawSrc).trim();
    const url = srcPath.startsWith("/") ? srcPath : "/" + srcPath;
    const props: Record<string, unknown> = { src: url };
    // The background and the v2 viewer options ride on sibling attributes
    // emitted into the same tag by the compiler.
    const bgMatch = rest.match(/data-nova-model-bg="([^"]*)"/);
    if (bgMatch) {
      const bg = unescapeHtmlAttribute(bgMatch[1]).trim();
      if (bg) props.background = bg;
    }
    const optsMatch = rest.match(/data-nova-model-opts="([^"]*)"/);
    if (optsMatch) {
      try {
        const opts = JSON.parse(unescapeHtmlAttribute(optsMatch[1]));
        if (opts && typeof opts === "object") {
          for (const [optKey, optValue] of Object.entries(opts)) {
            if (optValue !== null && optValue !== undefined) props[optKey] = optValue;
          }
        }
      } catch {
        // A malformed opts attribute must not kill the mount: the viewer
        // stays functional with its defaults.
      }
    }
    let serialized = "";
    try {
      serialized = JSON.stringify(props);
    } catch {
      serialized = '{"src":"' + url + '"}';
    }
    return `${_m} data-nova-widget-src="assets/bundles/${viewerBundleFile}" data-nova-widget-props="${escapeHtml(serialized)}">`;
  });
}

/**
 * F-55 v1: the official scene viewer island. The declarative `scene3d`
 * graph compiles to `data-nova-scene-props`; this island builds the actual
 * Three.js scene (camera, lights, objects, optional GLTF models) from it and
 * hosts the project's own three install.
 */
const SCENE_VIEWER_ISLAND_SOURCE = `// Generated by Nova (F-55): the official declarative scene viewer island.
// Builds a Three.js scene from the compiled "scene3d" graph. Nova
// regenerates this file on every build that uses a scene3d element.
import * as THREE from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";

export default function mount(api: {
  root: HTMLElement;
  action?: (actionStr: string) => void;
  props: {
    background?: string;
    nodes: Array<Record<string, any>>;
    timelines?: Array<Record<string, any>>;
  };
}): void {
  var root: HTMLElement = api.root;
  var props = api.props || { nodes: [] };
  var nodes: Array<Record<string, any>> = Array.isArray(props.nodes) ? props.nodes : [];
  var dispatchAction = typeof api.action === "function" ? api.action : null;
  root.textContent = "";
  var width = root.clientWidth || 480;
  var height = root.clientHeight || 360;
  var renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.setSize(width, height);
  renderer.domElement.style.width = "100%";
  renderer.domElement.style.display = "block";
  root.appendChild(renderer.domElement);

  var scene = new THREE.Scene();
  if (props.background) {
    scene.background = new THREE.Color(String(props.background));
  }
  if (scene.background === null || scene.background === undefined) {
    scene.background = new THREE.Color("#1e1b4b");
  }

  var camera: THREE.PerspectiveCamera = new THREE.PerspectiveCamera(60, width / height, 0.1, 1000);
  var cameraCamera = nodes.find(function (n: Record<string, any>) { return n.kind === "camera"; });
  if (cameraCamera) {
    if (cameraCamera.fov) camera.fov = Number(cameraCamera.fov);
    var lookAt = cameraCamera.lookAt;
    var pos = cameraCamera.pos || [0, 1.5, 4];
    camera.position.set(pos[0] || 0, pos[1] || 1.5, pos[2] || 4);
    if (Array.isArray(lookAt)) camera.lookAt(new THREE.Vector3(lookAt[0] || 0, lookAt[1] || 0, lookAt[2] || 0));
  } else {
    camera.position.set(0, 1.5, 4);
    camera.lookAt(0, 0, 0);
  }

  var lights = nodes.filter(function (n: Record<string, any>) { return n.kind === "light"; });
  for (var i = 0; i < lights.length; i++) {
    var light = lights[i];
    var lum = null;
    if (light.type === "directional") lum = new THREE.DirectionalLight(0xffffff, light.intensity == null ? 1 : Number(light.intensity));
    else if (light.type === "point") lum = new THREE.PointLight(0xffffff, light.intensity == null ? 1 : Number(light.intensity));
    else if (light.type === "spot") lum = new THREE.SpotLight(0xffffff, light.intensity == null ? 1 : Number(light.intensity));
    else lum = new THREE.AmbientLight(0xffffff, light.intensity == null ? 0.8 : Number(light.intensity));
    if (lum && Array.isArray(light.pos) && light.type !== "ambient") lum.position.set(light.pos[0] || 0, light.pos[1] || 0, light.pos[2] || 0);
    if (light.color && lum && typeof (lum as any).color !== "undefined") {
      try { (lum as any).color = new THREE.Color(String(light.color)); } catch (err) {}
    }
    if (lum) scene.add(lum);
  }

  var objects = nodes.filter(function (n: Record<string, any>) { return n.kind === "object"; });
  var loader = new GLTFLoader();
  // F-55 v3: the authored pose of every id'd object, so a timeline stop can
  // hand the transforms back exactly as the source declares them.
  var basePoses: Record<string, { pos: THREE.Vector3; rot: THREE.Euler; scale: THREE.Vector3 }> = {};
  var spinning: Array<{ obj: THREE.Object3D; speed: number }> = [];
  // F-55 v2: built-in looped motions. Every animator carries the base pose
  // it bobs, pulses or orbits around, and the timeline is seconds.
  var animators: Array<{ obj: THREE.Object3D; anim: string; speed: number; baseY: number; basePos: THREE.Vector3 }> = [];
  // F-55 v2: interactive objects. Hover raises an emissive highlight, a
  // click announces "nova:scene-click" (with the node id) and, when the
  // compiled graph carries one, routes to the action dispatcher through the
  // island bridge - the hydration runtime already handed it in.
  var clickables: Array<{ mesh: THREE.Object3D; onclick: string; id: string; hoverable: boolean; materials: Array<any> }> = [];
  var raycaster = new THREE.Raycaster();
  var pointer = new THREE.Vector2();
  var hoveredEntry: { mesh: THREE.Object3D; hoverable: boolean; materials: Array<any>; onclick: string; id: string } | null = null;
  function collectMaterials(obj: THREE.Object3D): Array<any> {
    var found: Array<any> = [];
    obj.traverse(function (child: THREE.Object3D) {
      var mat = (child as any).material;
      if (mat && mat.emissive) found.push(mat);
    });
    return found;
  }
  function isDescendant(ancestor: THREE.Object3D, node: THREE.Object3D): boolean {
    var walk = node;
    while (walk) {
      if (walk === ancestor) return true;
      walk = walk.parent as THREE.Object3D;
    }
    return false;
  }
  for (var j = 0; j < objects.length; j++) {
    (function (object: Record<string, any>) {
      var color = object.color ? String(object.color) : "#8b5cf6";
      var material = new THREE.MeshStandardMaterial({ color: new THREE.Color(color), roughness: object.roughness == null ? 0.4 : Number(object.roughness), metalness: object.metalness == null ? 0.1 : Number(object.metalness) });
      var mesh: THREE.Mesh | null = null;
      if (object.shape === "sphere") mesh = new THREE.Mesh(new THREE.SphereGeometry(1, 32, 24), material);
      else if (object.shape === "torus" || object.shape === "knot") mesh = new THREE.Mesh(new THREE.TorusKnotGeometry(0.7, 0.24, 128, 24), material);
      else if (object.shape === "cylinder") mesh = new THREE.Mesh(new THREE.CylinderGeometry(0.7, 0.7, 1.6, 32), material);
      else if (object.shape === "cone") mesh = new THREE.Mesh(new THREE.ConeGeometry(0.8, 1.6, 32), material);
      else if (object.shape === "plane") mesh = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), material);
      else mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), material);
      if (Array.isArray(object.pos)) mesh.position.set(object.pos[0] || 0, object.pos[1] || 0, object.pos[2] || 0);
      if (Array.isArray(object.rot)) mesh.rotation.set(object.rot[0] || 0, object.rot[1] || 0, object.rot[2] || 0);
      if (Array.isArray(object.scale)) mesh.scale.set(object.scale[0] == null ? 1 : object.scale[0], object.scale[1] == null ? 1 : object.scale[1], object.scale[2] == null ? 1 : object.scale[2]);
      if (object.id) mesh.name = String(object.id);
      if (mesh.name && !basePoses[mesh.name]) basePoses[mesh.name] = { pos: mesh.position.clone(), rot: mesh.rotation.clone(), scale: mesh.scale.clone() };
      scene.add(mesh);
      var speed = object.speed == null ? 1 : Number(object.speed);
      if (Number(object.spin)) spinning.push({ obj: mesh, speed: Number(object.spin) });
      else if (object.anim === "spin") spinning.push({ obj: mesh, speed: Number(object.spin) || 0.02 });
      var anim = object.anim ? String(object.anim) : "";
      if (anim === "bob") animators.push({ obj: mesh, anim: "bob", speed: speed, baseY: mesh.position.y, basePos: mesh.position.clone() });
      else if (anim === "pulse") animators.push({ obj: mesh, anim: "pulse", speed: speed, baseY: mesh.position.y, basePos: mesh.position.clone() });
      else if (anim === "orbit") animators.push({ obj: mesh, anim: "orbit", speed: speed, baseY: mesh.position.y, basePos: mesh.position.clone() });
      if (object.onclick || object.hover === true || object.id) {
        clickables.push({
          mesh: mesh,
          onclick: object.onclick ? String(object.onclick) : "",
          id: object.id ? String(object.id) : "",
          hoverable: object.hover === true,
          materials: collectMaterials(mesh)
        });
      }
      if (object.model) {
        loader.load(
          String(object.model),
          function (gltf: { scene: THREE.Object3D }) {
            gltf.scene.position.add(mesh.position);
            var inherited = mesh.rotation.clone();
            gltf.scene.rotation.copy(inherited);
            gltf.scene.name = mesh.name;
            scene.add(gltf.scene);
            if (Number(object.spin)) spinning.push({ obj: gltf.scene, speed: Number(object.spin) });
            scene.remove(mesh);
          }
        );
      }
    })(objects[j]);
  }

  // F-55 v3: declarative timelines. A run holds resolved tracks; playback is
  // started by the autostart flag or a "nova:scene-timeline" event that the
  // playTimeline/pauseTimeline/stopTimeline action strings dispatch.
  var timelineRuns: Array<Record<string, any>> = [];
  var propTimelines = Array.isArray(props.timelines) ? (props.timelines as Array<Record<string, any>>) : [];
  for (var t = 0; t < propTimelines.length; t++) {
    (function (tl: Record<string, any>, index: number) {
      var tracks: Array<Record<string, any>> = [];
      var defs = Array.isArray(tl.tracks) ? (tl.tracks as Array<Record<string, any>>) : [];
      for (var k = 0; k < defs.length; k++) {
        var def = defs[k];
        if (!def || typeof def.object !== "string" || !def.object.trim()) continue;
        if (!Array.isArray(def.keys) || def.keys.length === 0) continue;
        var keys = def.keys
          .map(function (key: { t?: unknown; v?: unknown[] }) {
            var v = Array.isArray(key.v) ? (key.v as unknown[]) : [];
            return { t: Number(key.t) || 0, x: Number(v[0]) || 0, y: Number(v[1]) || 0, z: Number(v[2]) || 0 };
          })
          .sort(function (a: { t: number }, b: { t: number }) { return a.t - b.t; });
        if (keys.length === 0) continue;
        tracks.push({ object: def.object.trim(), channel: ["pos", "rot", "scale"].includes(String(def.channel)) ? String(def.channel) : "pos", keys: keys });
      }
      if (tracks.length === 0) return;
      timelineRuns.push({
        name: typeof tl.name === "string" && tl.name.trim() ? tl.name.trim() : "timeline-" + (index + 1),
        duration: Math.max(0.05, Number(tl.duration) || 3),
        loop: ["restart", "pingpong", "none"].includes(String(tl.loop)) ? String(tl.loop) : "restart",
        easing: String(tl.easing || "linear"),
        autostart: String(tl.autostart) === "true",
        playing: false,
        startAt: 0,
        dir: 1,
        tracks: tracks
      });
    })(propTimelines[t], t);
  }
  function timelineEased(t: number, easing: string): number {
    var clamped = Math.max(0, Math.min(1, t));
    if (easing === "easeIn") return clamped * clamped;
    if (easing === "easeOut") return 1 - (1 - clamped) * (1 - clamped);
    if (easing === "easeInOut") return clamped < 0.5 ? 2 * clamped * clamped : 1 - 2 * (1 - clamped) * (1 - clamped);
    return clamped;
  }
  function timelineSampleVector(
    keys: Array<{ t: number; x: number; y: number; z: number }>,
    sec: number,
    easing: string
  ): [number, number, number] | null {
    if (keys.length === 0) return null;
    var first = keys[0];
    if (sec <= first.t) return [first.x, first.y, first.z];
    var last = keys[keys.length - 1];
    for (var i = 0; i < keys.length - 1; i++) {
      var a = keys[i];
      var b = keys[i + 1];
      if (sec >= a.t && sec <= b.t) {
        var span = b.t - a.t;
        var r = timelineEased(span <= 0 ? 1 : (sec - a.t) / span, easing);
        return [a.x + (b.x - a.x) * r, a.y + (b.y - a.y) * r, a.z + (b.z - a.z) * r];
      }
    }
    return [last.x, last.y, last.z];
  }
  function controlTimeline(name: string, cmd: string): void {
    for (var i = 0; i < timelineRuns.length; i++) {
      var run = timelineRuns[i];
      if (run.name !== name) continue;
      if (cmd === "play") {
        run.playing = true;
        if (run.startAt === 0) run.startAt = Date.now() / 1000;
      } else if (cmd === "pause") {
        run.playing = false;
      } else if (cmd === "stop") {
        run.playing = false;
        run.dir = 1;
        run.startAt = 0;
        for (var k = 0; k < run.tracks.length; k++) {
          var tgt = scene.getObjectByName(run.tracks[k].object);
          var base = tgt && basePoses[run.tracks[k].object] ? basePoses[run.tracks[k].object] : null;
          if (tgt && base) {
            tgt.position.copy(base.pos);
            tgt.rotation.copy(base.rot);
            tgt.scale.copy(base.scale);
          }
        }
      }
    }
  }
  window.addEventListener("nova:scene-timeline", function (ev: Event) {
    var detail = (ev as CustomEvent).detail;
    if (detail && typeof detail.name === "string") {
      controlTimeline(detail.name, String(detail.cmd || "play"));
    }
  });

  function pick(event: PointerEvent): THREE.Object3D | null {
    var rect = root.getBoundingClientRect();
    pointer.x = ((event.clientX - rect.left) / Math.max(rect.width, 1)) * 2 - 1;
    pointer.y = -((event.clientY - rect.top) / Math.max(rect.height, 1)) * 2 + 1;
    raycaster.setFromCamera(pointer, camera);
    var targets: THREE.Object3D[] = [];
    for (var c = 0; c < clickables.length; c++) targets.push(clickables[c].mesh);
    var hits = raycaster.intersectObjects(targets, true);
    return hits.length > 0 ? hits[0].object : null;
  }
  function setHighlight(entry: { materials: Array<any>; hoverable: boolean } | null, on: boolean): void {
    if (!entry) return;
    for (var m = 0; m < entry.materials.length; m++) {
      try {
        if (on) {
          entry.materials[m].emissive = new THREE.Color(0x4c1d95);
          entry.materials[m].emissiveIntensity = 0.55;
        } else {
          entry.materials[m].emissiveIntensity = 0;
        }
      } catch (err) {}
    }
  }
  root.addEventListener("pointermove", function (event: PointerEvent) {
    var found = pick(event);
    var hit: typeof hoveredEntry = null;
    if (found) {
      for (var c = 0; c < clickables.length; c++) {
        var entry = clickables[c];
        if (entry.hoverable && (found === entry.mesh || isDescendant(entry.mesh, found))) hit = entry;
      }
    }
    if (hit !== hoveredEntry) {
      setHighlight(hoveredEntry, false);
      hoveredEntry = hit;
      setHighlight(hoveredEntry, true);
      root.style.cursor = hoveredEntry ? "pointer" : "";
    }
  });
  root.addEventListener("pointerleave", function () {
    setHighlight(hoveredEntry, false);
    hoveredEntry = null;
    root.style.cursor = "";
  });
  root.addEventListener("pointerdown", function (event: PointerEvent) {
    var found = pick(event);
    if (!found) return;
    for (var c = 0; c < clickables.length; c++) {
      var entry = clickables[c];
      if (found === entry.mesh || isDescendant(entry.mesh, found)) {
        window.dispatchEvent(new CustomEvent("nova:scene-click", { detail: { id: entry.id } }));
        if (entry.onclick && typeof api.action === "function") {
          try { api.action(entry.onclick); } catch (err) {}
        }
        return;
      }
    }
  });

  var raf = 0;
  var render = function (): void {
    var now = Date.now() / 1000;
    // F-55 v3: timelines drive the covered channels this frame; anything the
    // timeline did not cover keeps its usual behavior.
    var timelineCovered: Record<string, boolean> = {};
    for (var tr = 0; tr < timelineRuns.length; tr++) {
      var run = timelineRuns[tr];
      if (!run.playing) continue;
      var forward = run.dir >= 0;
      var elapsed = forward ? now - run.startAt : run.duration - (now - run.startAt);
      if (elapsed >= run.duration) {
        if (run.loop === "restart") {
          run.startAt += run.duration;
          elapsed -= run.duration;
        } else if (run.loop === "pingpong") {
          run.dir = forward ? -1 : 1;
          run.startAt = now;
          elapsed = 0;
        } else {
          run.playing = false;
          run.dir = 1;
          run.startAt = 0;
          window.dispatchEvent(new CustomEvent("nova:scene-timeline-end", { detail: { name: run.name } }));
          continue;
        }
      }
      if (elapsed < 0) {
        if (run.loop === "pingpong" && !forward) {
          run.dir = 1;
          run.startAt = now;
        }
        elapsed = 0;
      }
      for (var tk = 0; tk < run.tracks.length; tk++) {
        var track = run.tracks[tk];
        var sample = timelineSampleVector(track.keys, elapsed, run.easing);
        if (!sample) continue;
        var tgt = scene.getObjectByName(track.object);
        if (!tgt) continue;
        timelineCovered[track.object + ":" + track.channel] = true;
        if (track.channel === "rot") tgt.rotation.set(sample[0], sample[1], sample[2]);
        else if (track.channel === "scale") tgt.scale.set(sample[0], sample[1], sample[2]);
        else tgt.position.set(sample[0], sample[1], sample[2]);
      }
    }
    for (var s = 0; s < spinning.length; s++) {
      if (timelineCovered[spinning[s].obj.name + ":rot"]) continue;
      spinning[s].obj.rotation.y += spinning[s].speed;
    }
    for (var a = 0; a < animators.length; a++) {
      var an = animators[a];
      if (an.anim === "bob") {
        if (!timelineCovered[an.obj.name + ":pos"]) an.obj.position.y = an.baseY + Math.sin(now * an.speed * Math.PI * 2) * 0.25;
      } else if (an.anim === "pulse") {
        if (!timelineCovered[an.obj.name + ":scale"]) {
          var p = 1 + Math.sin(now * an.speed * Math.PI * 2) * 0.15;
          an.obj.scale.set(p, p, p);
        }
      } else if (an.anim === "orbit") {
        if (!timelineCovered[an.obj.name + ":pos"]) {
          var angle = now * an.speed * Math.PI * 2;
          an.obj.position.x = an.basePos.x + Math.cos(angle) * 1.2;
          an.obj.position.z = an.basePos.z + Math.sin(angle) * 1.2;
          an.obj.position.y = an.basePos.y;
        }
      }
    }
    renderer.render(scene, camera);
    raf = requestAnimationFrame(render);
  };
  for (var ar = 0; ar < timelineRuns.length; ar++) {
    if (timelineRuns[ar].autostart) controlTimeline(timelineRuns[ar].name, "play");
  }
  render();
}
`;

/** Write the shipped scene viewer into the project; returns its entry path. */
function shippedSceneViewerEntry(projectDir: string): string {
  const dir = path.join(projectDir, ".nova", "islands");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "nova-scene-viewer.ts");
  fs.writeFileSync(file, SCENE_VIEWER_ISLAND_SOURCE, "utf8");
  return file;
}

/** One bundle of the shipped scene viewer: resolved once per page. */
async function bundleShippedSceneViewer(
  bundler: { bundle: (req: { kind: "bundle.entry"; entry: string; params: { format: "esm"; minify: boolean } }) => Promise<{ bytes: Uint8Array; hash: string }> },
  projectDir: string
): Promise<string> {
  const entry = shippedSceneViewerEntry(projectDir);
  const output = await bundler.bundle({
    kind: "bundle.entry",
    entry,
    params: { format: "esm", minify: true },
  });
  const fileName = `nova-scene-viewer-${output.hash.slice(0, 12)}.js`;
  importAsset(projectDir, fileName, output.bytes, { subdir: "bundles" });
  return fileName;
}

/**
 * F-55: turn every `data-nova-scene-props` marker into a widget mount of the
 * shipped scene viewer island. The props belong to the graph JSON the
 * compiler embedded in the marker.
 */
export function rewriteScenes(html: string, sceneBundleFile: string): string {
  return html.replace(/data-nova-scene-props="([^"]*)"/g, (_m, rawProps: string) => {
    const props = unescapeHtmlAttribute(rawProps);
    return `${_m} data-nova-widget-src="assets/bundles/${sceneBundleFile}" data-nova-widget-props="${props}"`;
  });
}

/**
 * F-11 v3: pages built outside the export (the streaming SSR server) still
 * need their islands resolved and bundled. The DevServer preview and the SSR
 * server both apply exactly this bundle pipeline, so there is no fork
 * between them: one behavior, one default.
 */
export async function bundlePageIslands(
  projectDir: string,
  html: string,
  bundler: { bundle: (req: { kind: "bundle.entry"; entry: string; params: { format: "esm"; minify: boolean } }) => Promise<{ bytes: Uint8Array; hash: string }> }
): Promise<string> {
  if (
    html.indexOf("data-nova-widget-src") < 0 &&
    html.indexOf("data-nova-css-src") < 0 &&
    html.indexOf("data-nova-model-src") < 0 &&
    html.indexOf("data-nova-scene-props") < 0
  ) {
    return html;
  }
  let result = await rewriteIslandEntries(html, projectDir, async (entryAbs) => {
    const params = { format: "esm" as const, minify: true };
    const output = await bundler.bundle({ kind: "bundle.entry", entry: entryAbs, params });
    const baseName = path.basename(entryAbs).replace(/\.[^.]+$/, "");
    const suffix = path.extname(entryAbs).toLowerCase() === ".css" ? ".css" : ".js";
    const fileName = `${baseName}-${output.hash.slice(0, 12)}${suffix}`;
    importAsset(projectDir, fileName, output.bytes, { subdir: "bundles" });
    return { fileName, bytes: output.bytes };
  });
  if (result.indexOf("data-nova-model-src") >= 0) {
    const viewerFile = await bundleShippedModelViewer(bundler, projectDir);
    result = rewriteModelViewers(result, viewerFile);
  }
  if (result.indexOf("data-nova-scene-props") >= 0) {
    const sceneViewerFile = await bundleShippedSceneViewer(bundler, projectDir);
    result = rewriteScenes(result, sceneViewerFile);
  }
  return result;
}

/**
 * F-11 v3: computes a page at request time and returns fully-bundled HTML for
 * it. This is the compile-side half of streaming SSR: the server calls it per
 * request (single-flight coalescing is the caller's decision) and streams the
 * result. Without `scenes`/`three` islands the rewrite is a no-op.
 *
 * F-11 v4: with `urlPath` the *route* page is rendered, not the default entry
 * (exact route match against the manifest, trailing slash tolerant).
 */
export async function renderSsrPage(projectDir: string, urlPath?: string): Promise<string> {
  const entryFile = await ssrEntryFileFor(projectDir, urlPath);
  const result = await ProjectPipeline.runAsync(projectDir, { enableStudioBridge: false, entryFile });
  if (!result.success || typeof result.html !== "string") {
    const firstError = result.diagnostics.find((d) => d.severity === "error");
    throw new Error(
      firstError ? `SSR compile failed: ${firstError.code} - ${firstError.message}` : "SSR compile failed"
    );
  }
  return bundlePageIslands(projectDir, result.html, new Bundler({ maxConcurrentJobs: 2 }));
}

/** Resolves a request URL to the route's source file, if the manifest maps it. */
async function ssrEntryFileFor(projectDir: string, urlPath?: string): Promise<string | undefined> {
  if (!urlPath || urlPath === "/") return undefined;
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(projectDir, "nova.project.json"), "utf-8"));
    const routes = raw?.routes;
    if (!routes || typeof routes !== "object" || Array.isArray(routes)) return undefined;
    const trimmed = urlPath.replace(/\/+$/, "");
    for (const candidate of [urlPath, trimmed, `${trimmed}/`]) {
      const file = (routes as Record<string, unknown>)[candidate];
      if (typeof file === "string" && file.length > 0) return file;
    }
  } catch {
    // No manifest or unreadable: the default entry page is the page.
  }
  return undefined;
}

/**
 * F-11 v4: the client half of streamed fragments. Each arriving chunk turns
 * into a live `<template data-nova-route>` the client router already knows
 * how to swap in - so a route delivered by the stream navigates without a
 * second fetch.
 */
const SSR_STREAM_SHIM =
  `<script>(function(){window.__nova_stream_fragment=function(route,info,html){` +
  `try{var routes=window.__nova_routes||(window.__nova_routes={});if(info)routes[route]=info;` +
  `var tpl=document.createElement('template');tpl.setAttribute('data-nova-route',route);` +
  `tpl.innerHTML=html;(document.body||document.documentElement).appendChild(tpl);}catch(e){}};})();</script>`;

/** A producer/consumer queue: the pipeline pushes chunks, the response consumes. */
class SsrChunkQueue {
  private chunks: string[] = [];
  private resolvers: Array<() => void> = [];
  private failed: Error | null = null;
  private closed = false;

  push(chunk: string): void {
    this.chunks.push(chunk);
    this.release();
  }

  fail(error: Error): void {
    this.failed = error;
    this.release();
  }

  close(): void {
    this.closed = true;
    this.release();
  }

  private release(): void {
    for (const resolve of this.resolvers.splice(0)) resolve();
  }

  async *iterate(): AsyncGenerator<string> {
    for (;;) {
      const chunk = this.chunks.shift();
      if (chunk !== undefined) {
        yield chunk;
        continue;
      }
      if (this.failed) throw this.failed;
      if (this.closed) return;
      await new Promise<void>((resolve) => this.resolvers.push(resolve));
    }
  }
}

/**
 * F-11 v4: **out-of-order streaming SSR.** The entry page (the shell, with
 * the route registry but no inline templates) is bundled and emitted first;
 * every route then renders concurrently and is emitted as a
 * `__nova_stream_fragment(...)` script chunk the moment it finishes -
 * completion order, not route order. The visitor's browser can paint the
 * shell and hydrate early routes while the rest is still rendering.
 *
 * Failure semantics: an error before the first chunk rejects the iterator;
 * an error after chunks have flowed throws mid-iteration and the server must
 * destroy the response (headers are already sent).
 */
export async function* streamSsrResponse(projectDir: string, urlPath?: string): AsyncGenerator<string> {
  const queue = new SsrChunkQueue();
  const entryFile = await ssrEntryFileFor(projectDir, urlPath);
  const bundler = new Bundler({ maxConcurrentJobs: 2 });

  void (async () => {
    try {
      const result = await ProjectPipeline.runAsync(projectDir, {
        enableStudioBridge: false,
        entryFile,
        streamRoutes: {
          onShell: async (shell: string) => {
            queue.push(await bundlePageIslands(projectDir, shell + SSR_STREAM_SHIM, bundler));
          },
          onFragment: async (
            route: string,
            html: string,
            info: { loads: Record<string, string>; state: Record<string, unknown> }
          ) => {
            const bundled = await bundlePageIslands(projectDir, html, bundler);
            queue.push(
              `<script>__nova_stream_fragment(${safeJsonForScript(route)}, ${safeJsonForScript(info)}, ${safeJsonForScript(bundled)});</script>\n`
            );
          },
        },
      });
      if (!result.success) {
        const firstError = result.diagnostics.find((d) => d.severity === "error");
        throw new Error(
          firstError ? `SSR compile failed: ${firstError.code} - ${firstError.message}` : "SSR compile failed"
        );
      }
    } catch (err) {
      queue.fail(err instanceof Error ? err : new Error(String(err)));
      return;
    }
    queue.close();
  })();

  yield* queue.iterate();
}

// Short-lived cache for interactive Studio API listings. The pipeline itself always rescans to
// stay correct; this only removes repeated synchronous full-tree walks during rapid UI polling.
let novaFilesCache: { dir: string; at: number; files: string[] } | null = null;
const NOVA_FILES_CACHE_TTL_MS = 250;

export function invalidateNovaFilesCache(): void {
  novaFilesCache = null;
}

export function listNovaFilesCached(dir: string): string[] {
  const now = Date.now();
  if (novaFilesCache && novaFilesCache.dir === dir && now - novaFilesCache.at < NOVA_FILES_CACHE_TTL_MS) {
    return novaFilesCache.files.slice();
  }
  const files = findNovaFiles(dir, dir);
  novaFilesCache = { dir, at: now, files };
  return files.slice();
}

export function injectStaleWarning(html: string, diagnostics: Diagnostic[]): string {
  const errorItems = diagnostics
    .filter((d) => d.severity === "error")
    .map((d) => `<li><strong>${escapeHtml(d.code)}</strong>: ${escapeHtml(d.message)}</li>`)
    .join("");

  const banner = `
  <div id="nova-stale-warning" style="position:fixed;top:0;left:0;right:0;z-index:999999;background:#7f1d1d;color:#fecaca;padding:0.75rem 1.25rem;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;font-size:13px;border-bottom:2px solid #ef4444;box-shadow:0 4px 6px -1px rgba(0,0,0,0.3);line-height:1.4;">
    <div style="display:flex;align-items:center;justify-content:space-between;font-weight:600;margin-bottom:0.25rem;">
      <span style="display:flex;align-items:center;gap:0.5rem;">
        <span style="font-size:16px;">⚠️</span>
        <span>Stale Preview: Compilation blocked by diagnostics</span>
      </span>
      <span style="font-size:11px;background:#991b1b;color:#fca5a5;padding:2px 8px;border-radius:4px;font-weight:500;">
        Showing Previous Working Build
      </span>
    </div>
    <ul style="margin:0.25rem 0 0 1.5rem;padding:0;font-size:12px;color:#fee2e2;">
      ${errorItems || "<li>Invalid syntax or missing root component</li>"}
    </ul>
  </div>
  <div style="height:60px;"></div>`;

  if (html.includes("<body>")) {
    return html.replace("<body>", `<body>\n${banner}`);
  }
  return `${banner}\n${html}`;
}

/**
 * Replace the `{path}` references of a text with their values from the scope.
 *
 * A reference that resolves to nothing is left as it is, so a missing value
 * shows up in the page instead of silently becoming an empty string.
 */
function interpolateWith(text: string, scope: Record<string, any>): string {
  let result = text;
  const matches = text.match(INTERPOLATION_RE);
  if (!matches) return result;
  for (const match of matches) {
    const name = match.slice(1, -1);
    const value = resolveValue(name, scope);
    if (value !== undefined) {
      result = result.split(`{${name}}`).join(String(value));
    }
  }
  return result;
}

export function resolveValue(token: string, scope: Record<string, any>): any {
  const trimmed = token.trim();
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (trimmed === "null") return null;
  if (trimmed === "undefined") return undefined;
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return unescapeNovaString(trimmed.slice(1, -1));
  }
  if (!isNaN(Number(trimmed)) && trimmed !== "") {
    return Number(trimmed);
  }

  // Nested property path: item.title, todo.user.name, etc.
  if (trimmed.includes(".")) {
    const parts = trimmed.split(".");
    let curr: any = scope;
    for (const part of parts) {
      if (curr === null || curr === undefined || typeof curr !== "object") {
        return undefined;
      }
      curr = curr[part];
    }
    return curr;
  }

  return scope ? scope[trimmed] : undefined;
}

type CondToken = { kind: "op"; value: string } | { kind: "paren"; value: "(" | ")" } | { kind: "operand"; value: string };

function tokenizeCondition(expr: string): CondToken[] {
  const tokens: CondToken[] = [];
  let i = 0;
  const n = expr.length;
  const twoCharOps = ["===", "!==", "==", "!=", ">=", "<=", "&&", "||"];
  while (i < n) {
    const c = expr[i];
    if (c === " " || c === "\t" || c === "\n" || c === "\r") {
      i++;
      continue;
    }
    if (c === "(" || c === ")") {
      tokens.push({ kind: "paren", value: c });
      i++;
      continue;
    }
    let matchedOp: string | undefined;
    for (const op of twoCharOps) {
      if (expr.startsWith(op, i)) {
        matchedOp = op;
        break;
      }
    }
    if (matchedOp) {
      tokens.push({ kind: "op", value: matchedOp });
      i += matchedOp.length;
      continue;
    }
    if (c === "!" || c === ">" || c === "<") {
      tokens.push({ kind: "op", value: c });
      i++;
      continue;
    }
    // A lone `=` (the kernel tokenizer splits `===` into `==` + `=`) becomes
    // an op token the parser ignores: without this the bare-operand scan
    // below never advances and the renderer hangs.
    if (c === "=") {
      tokens.push({ kind: "op", value: "=" });
      i++;
      continue;
    }
    if (c === '"' || c === "'") {
      const quote = c;
      const start = i;
      i++;
      while (i < n) {
        if (expr[i] === "\\") {
          i += 2;
          continue;
        }
        if (expr[i] === quote) {
          i++;
          break;
        }
        i++;
      }
      tokens.push({ kind: "operand", value: expr.slice(start, i) });
      continue;
    }
    // Bare operand (property path, number, true/false/null, identifier)
    const start = i;
    while (i < n && !/[\s()!<>=&|]/.test(expr[i])) i++;
    tokens.push({ kind: "operand", value: expr.slice(start, i) });
  }
  return tokens;
}

export function evaluateCondition(expr: string, scope: Record<string, any>): boolean {
  const trimmed = expr.trim();
  if (!trimmed) return false;

  const tokens = tokenizeCondition(trimmed);
  let pos = 0;
  const compareOps = new Set(["===", "==", "!==", "!=", ">=", "<=", ">", "<"]);

  function peek(): CondToken | undefined {
    return tokens[pos];
  }
  function next(): CondToken | undefined {
    return tokens[pos++];
  }

  function parseOr(): boolean {
    let left = parseAnd();
    while (peek()?.kind === "op" && (peek() as { value: string }).value === "||") {
      next();
      const right = parseAnd();
      left = left || right;
    }
    return left;
  }

  function parseAnd(): boolean {
    let left = parseUnary();
    while (peek()?.kind === "op" && (peek() as { value: string }).value === "&&") {
      next();
      const right = parseUnary();
      left = left && right;
    }
    return left;
  }

  function parseUnary(): boolean {
    const t = peek();
    if (t && t.kind === "op" && t.value === "!") {
      next();
      return !parseUnary();
    }
    return parsePrimary();
  }

  function parsePrimary(): boolean {
    const t = peek();
    if (!t) return false;

    if (t.kind === "paren" && t.value === "(") {
      next();
      const value = parseOr();
      if (peek()?.kind === "paren" && (peek() as { value: string }).value === ")") next();
      return value;
    }

    if (t.kind === "operand") {
      next();
      const opTok = peek();
      if (opTok && opTok.kind === "op" && compareOps.has(opTok.value)) {
        next();
        const rhsTok = next();
        const rhs = rhsTok && rhsTok.kind === "operand" ? rhsTok.value : "";
        const leftVal = resolveValue(t.value, scope);
        const rightVal = resolveValue(rhs, scope);
        switch (opTok.value) {
          case "==":
          case "===":
            return leftVal == rightVal;
          case "!=":
          case "!==":
            return leftVal != rightVal;
          case ">":
            return Number(leftVal) > Number(rightVal);
          case ">=":
            return Number(leftVal) >= Number(rightVal);
          case "<":
            return Number(leftVal) < Number(rightVal);
          case "<=":
            return Number(leftVal) <= Number(rightVal);
        }
      }
      return Boolean(resolveValue(t.value, scope));
    }

    // Unexpected token: consume and treat as false to keep parsing.
    next();
    return false;
  }

  return parseOr();
}

/**
 * The initial state of a component, plus the data sources it declares.
 *
 * A state declared as `state x = load("/api/…")` starts out as the loading
 * state; the URL is returned separately so the runtime can fetch it.
 */
function initialStateOf(
  state: Array<{ name: string; initialValue: string | number | boolean; load?: string }> | undefined
): { state: Record<string, unknown>; loads: Record<string, string> } {
  const result: Record<string, unknown> = {};
  const loads: Record<string, string> = {};
  for (const entry of state ?? []) {
    if (entry.load !== undefined) {
      result[entry.name] = { loading: true, data: null, error: null };
      loads[entry.name] = entry.load;
    } else {
      result[entry.name] = entry.initialValue;
    }
  }
  return { state: result, loads };
}


/**
 * The component kit (F-06). These elements carry structure, so they compile
 * to more than one HTML node: the author's children become the body.
 *
 * They are deliberately *structural* - they carry no behavior, so they need
 * no runtime JavaScript and they work in the exported page, in the Studio
 * preview and in the server-rendered output alike.
 */
const NOVA_COMPONENT_TAGS = new Set(["card", "field", "stat", "badge", "icon", "dialog"]);
const NOVA_BADGE_TONES = new Set(["success", "warning", "danger", "info", "neutral"]);
const NOVA_DELTA_TONES = new Set(["up", "down"]);

/**
 * Render a component element, or return null when the node is not one.
 */
function renderNovaComponent(
  node: ElementNode,
  innerHtml: string,
  scope: Record<string, any> | null,
  enableStudioBridge: boolean,
  motionNames?: Set<string> | null
): string | null {
  const tag = String(node.tag || "").toLowerCase();
  if (!NOVA_COMPONENT_TAGS.has(tag)) return null;

  const raw = (name: string): string => {
    const value = node.attributes ? (node.attributes as any)[name] : undefined;
    if (value === undefined || value === null) return "";
    let text = String(value);
    const matches = text.match(INTERPOLATION_RE);
    if (matches && scope) {
      for (const m of matches) {
        const varName = m.slice(1, -1);
        const resolved = resolveValue(varName, scope);
        if (resolved !== undefined) text = text.split(`{${varName}}`).join(String(resolved));
      }
    }
    return text;
  };

  const authorClass = raw("class").trim();
  const classAttr = (base: string): string =>
    authorClass ? base + " " + escapeHtml(authorClass) : base;
  const idAttr = (): string => {
    const id = raw("id").trim();
    return id ? ' id="' + escapeHtml(id) + '"' : "";
  };
  const bridgeAttr = (): string =>
    enableStudioBridge && node.id ? ' data-nova-id="' + escapeHtml(node.id) + '"' : "";
  // A component can be animated like any other element: the motion attribute
  // is honoured here, or a card could never move.
  const motionAttr = (): string => {
    const value = node.attributes ? (node.attributes as any)["animation"] : undefined;
    if (value === undefined || value === null) return "";
    let names = parseAnimationNames(String(value));
    if (motionNames) names = names.filter((name: string) => motionNames.has(name));
    if (names.length === 0) return "";
    return ' ' + MOTION_ATTR + '="' + escapeHtml(names.join(" ")) + '"';
  };

  if (tag === "dialog") {
    // A dialog is the first component that carries behaviour: it opens, it
    // closes, it takes the focus and it answers the Escape key. The runtime
    // does the work; the markup only says what it is.
    const dialogId = raw("id").trim();
    const title = raw("title").trim();
    const titleId = dialogId ? dialogId + "-title" : "";
    const open = String(raw("open")).trim().toLowerCase() === "true";
    const label = title || raw("label").trim();
    return (
      "<div" + idAttr() + bridgeAttr() + motionAttr() +
      ' class="' + classAttr("nova-dialog") + '" data-nova-component="dialog"' +
      (dialogId ? ' data-nova-dialog="' + escapeHtml(dialogId) + '"' : "") +
      (open ? ' data-nova-dialog-open="true"' : "") +
      ' role="dialog" aria-modal="true"' +
      (titleId ? ' aria-labelledby="' + escapeHtml(titleId) + '"' : "") +
      (open ? "" : " hidden") + ">" +
      '<div class="nova-dialog-backdrop" data-nova-dialog-backdrop></div>' +
      '<div class="nova-dialog-panel" data-nova-dialog-focus tabindex="-1">' +
      '<div class="nova-dialog-header">' +
      (titleId ? '<h3 class="nova-dialog-title" id="' + escapeHtml(titleId) + '">' + escapeHtml(label) + "</h3>" : "") +
      '<button type="button" class="nova-dialog-close" data-nova-dialog-close aria-label="Close">\u00d7</button>' +
      "</div>" +
      '<div class="nova-dialog-body">' + innerHtml + "</div>" +
      "</div>" +
      "</div>"
    );
  }

  if (tag === "icon") {
    const name = raw("name").trim().toLowerCase();
    const sizeRaw = Number(raw("size"));
    const size = Number.isFinite(sizeRaw) && sizeRaw > 0 && sizeRaw <= 512 ? sizeRaw : 20;
    const icon = findNovaIcon(name);
    const title = raw("title").trim();
    const label = raw("label").trim();
    const a11y = title || label
      ? ' role="img" aria-label="' + escapeHtml(title || label) + '"'
      : ' aria-hidden="true"';
    if (!icon) {
      // An unknown name is visible, never silent: a dashed circle with the
      // name the author wrote.
      return (
        '<svg' + idAttr() + bridgeAttr() + ' class="' + classAttr("nova-icon nova-icon--unknown") +
        '" width="' + size + '" height="' + size + '" viewBox="0 0 24 24" fill="none" stroke="currentColor"' +
        ' stroke-width="2" stroke-dasharray="3 3" data-nova-icon="' + escapeHtml(name) + '"' + a11y + ">" +
        '<circle cx="12" cy="12" r="8"></circle></svg>'
      );
    }
    const body =
      (icon.path ? '<path d="' + escapeHtml(icon.path) + '"></path>' : "") +
      (icon.path2 ? '<path d="' + escapeHtml(icon.path2) + '"></path>' : "") +
      (icon.path3 ? '<path d="' + escapeHtml(icon.path3) + '"></path>' : "") +
      (icon.circle
        ? '<circle cx="' + icon.circle.cx + '" cy="' + icon.circle.cy + '" r="' + icon.circle.r + '"></circle>'
        : "") +
      (icon.line
        ? '<line x1="' + icon.line.x1 + '" y1="' + icon.line.y1 + '" x2="' + icon.line.x2 + '" y2="' + icon.line.y2 + '"></line>'
        : "") +
      (icon.line2
        ? '<line x1="' + icon.line2.x1 + '" y1="' + icon.line2.y1 + '" x2="' + icon.line2.x2 + '" y2="' + icon.line2.y2 + '"></line>'
        : "") +
      (icon.line3
        ? '<line x1="' + icon.line3.x1 + '" y1="' + icon.line3.y1 + '" x2="' + icon.line3.x2 + '" y2="' + icon.line3.y2 + '"></line>'
        : "");
    return (
      '<svg' + idAttr() + bridgeAttr() + ' class="' + classAttr("nova-icon nova-icon--" + icon.name) +
      '" width="' + size + '" height="' + size + '" viewBox="0 0 24 24" fill="none" stroke="currentColor"' +
      ' stroke-width="2" stroke-linecap="round" stroke-linejoin="round" data-nova-icon="' + escapeHtml(icon.name) +
      '"' + a11y + motionAttr() + ">" + body + "</svg>"
    );
  }

  if (tag === "badge") {
    const toneRaw = raw("tone").trim().toLowerCase();
    const tone = NOVA_BADGE_TONES.has(toneRaw) ? toneRaw : "neutral";
    const text = raw("text") || raw("label") || raw("content");
    return (
      "<span" + idAttr() + bridgeAttr() + ' class="' + classAttr("nova-badge nova-badge--" + tone) +
      '" data-nova-component="badge"' + motionAttr() + '>' + escapeHtml(text) + "</span>"
    );
  }

  if (tag === "stat") {
    const label = raw("label");
    const value = raw("value");
    const delta = raw("delta");
    const deltaRaw = raw("deltaTone").trim().toLowerCase();
    const deltaTone = NOVA_DELTA_TONES.has(deltaRaw) ? deltaRaw : "up";
    return (
      "<div" + idAttr() + bridgeAttr() + ' class="' + classAttr("nova-stat") +
      '" data-nova-component="stat"' + motionAttr() + '>' +
      (label ? '<span class="nova-stat-label">' + escapeHtml(label) + "</span>" : "") +
      (value ? '<span class="nova-stat-value">' + escapeHtml(value) + "</span>" : "") +
      (delta
        ? '<span class="nova-stat-delta nova-stat-delta--' + deltaTone + '">' + escapeHtml(delta) + "</span>"
        : "") +
      "</div>"
    );
  }

  if (tag === "field") {
    const label = raw("label");
    const help = raw("help");
    const error = raw("error");
    const forId = raw("for").trim();
    return (
      "<div" + idAttr() + bridgeAttr() + ' class="' + classAttr("nova-field") +
      '" data-nova-component="field"' + motionAttr() + '>' +
      (label
        ? '<label class="nova-field-label"' + (forId ? ' for="' + escapeHtml(forId) + '"' : "") + ">" +
          escapeHtml(label) + "</label>"
        : "") +
      '<div class="nova-field-control">' + innerHtml + "</div>" +
      (help ? '<p class="nova-field-help">' + escapeHtml(help) + "</p>" : "") +
      (error ? '<p class="nova-field-error" role="alert">' + escapeHtml(error) + "</p>" : "") +
      "</div>"
    );
  }

  // card
  const title = raw("title");
  const subtitle = raw("subtitle");
  const footer = raw("footer");
  return (
    "<div" + idAttr() + bridgeAttr() + ' class="' + classAttr("nova-card") +
    '" data-nova-component="card"' + motionAttr() + '>' +
    (title || subtitle
      ? '<div class="nova-card-header">' +
        (title ? '<h3 class="nova-card-title">' + escapeHtml(title) + "</h3>" : "") +
        (subtitle ? '<p class="nova-card-subtitle">' + escapeHtml(subtitle) + "</p>" : "") +
        "</div>"
      : "") +
    '<div class="nova-card-body">' + innerHtml + "</div>" +
    (footer ? '<div class="nova-card-footer">' + escapeHtml(footer) + "</div>" : "") +
    "</div>"
  );
}

export class WebCompiler {
  private activeFragmentCache: RenderFragmentCache | null = null;
  private activeRenderStats: RenderCacheStats | null = null;
  private staticSigMemo: Map<ElementNode, string | null> | null = null;
  private activeResponsiveDecls: Map<string, string[]> | null = null;
  private activeResponsiveSelectors: Set<string> | null = null;
  private activeMotion: MotionDocument | null = null;
  /** The shared stores of the page being rendered. */
  private activeStores: Record<string, any> = {};
  private activeMotionNames: Set<string> | null = null;
  private activeTableDepth = 0;

  /**
   * Compiles an ElementNode tree into valid semantic HTML5 with strict context escaping.
   * Note: Raw HTML bypass has been removed for absolute injection defense.
   */
  public compileToHtml(root: ElementNode, options: CompileOptions = {}): string {
    options.cancellationToken?.throwIfCancelled();
    this.beginRender(options);
    try {
      const title = escapeHtml(options.title || "Nova App");
      const bodyHtml = this.renderNode(
        root,
        options.componentResolver,
        0,
        options.cancellationToken,
        options.enableStudioBridge,
        options.state,
        options.props
      );
      return this.wrapHtml(title, bodyHtml, options);
    } finally {
      this.endRender();
    }
  }

  private beginRender(options: CompileOptions): void {
    // The stores are in scope for every component, so a template can read
    // them wherever it is.
    this.activeStores = initialStoreValues(options.stores);
    this.activeFragmentCache = options.fragmentCache ?? null;
    this.activeRenderStats = options.renderStats ?? null;
    this.staticSigMemo = this.activeFragmentCache ? new Map() : null;
    this.activeResponsiveDecls = new Map();
    this.activeResponsiveSelectors = new Set();
    this.activeMotion = options.motion ?? null;
    this.activeMotionNames = options.motion
      ? new Set(options.motion.animations.map((a) => a.name))
      : null;
  }

  private endRender(): void {
    this.activeFragmentCache = null;
    this.activeRenderStats = null;
    this.staticSigMemo = null;
    this.activeResponsiveDecls = null;
    this.activeResponsiveSelectors = null;
    this.activeMotion = null;
    this.activeMotionNames = null;
  }

  /**
   * Collects per-breakpoint style declarations for `node` and returns the `data-nv-r`
   * selector value when the node has any responsive override, else null. The base styles
   * are *also* routed into the stylesheet (not inline) so cascade order applies cleanly.
   */
  private collectResponsiveStyles(
    node: ElementNode
  ): { selector: string; hasResponsive: boolean; base: string[]; overrides: Map<string, string[]> } | null {
    const styles = node.styles || {};
    const baseDecls: string[] = [];
    const overrides = new Map<string, string[]>();
    let hasResponsive = false;
    for (const k of Object.keys(styles)) {
      const resp = splitResponsiveStyleKey(k);
      const safeProp = sanitizeCssPropertyName(resp ? resp.property : k);
      if (!safeProp) continue;
      const safeVal = sanitizeCssValue(styles[k]);
      if (!safeVal) continue;
      if (resp) {
        hasResponsive = true;
        const arr = overrides.get(resp.breakpoint) ?? [];
        arr.push(`${safeProp}: ${safeVal}`);
        overrides.set(resp.breakpoint, arr);
      } else {
        baseDecls.push(`${safeProp}: ${safeVal}`);
      }
    }
    if (!hasResponsive) return null;

    const selector = safeResponsiveSelector(node.id);
    this.activeResponsiveSelectors?.add(selector);
    if (baseDecls.length > 0) {
      const key = `${selector}\u0001base`;
      const arr = this.activeResponsiveDecls!.get(key) ?? [];
      arr.push(...baseDecls);
      this.activeResponsiveDecls!.set(key, arr);
    }
    for (const [bp, decls] of overrides) {
      const key = `${selector}\u0001${bp}`;
      const arr = this.activeResponsiveDecls!.get(key) ?? [];
      arr.push(...decls);
      this.activeResponsiveDecls!.set(key, arr);
    }
    return { selector, hasResponsive, base: baseDecls, overrides };
  }

  /**
   * Async rendering yields periodically so cancellation, preview requests, and file-system events
   * can be processed during large renders. The synchronous API remains available for CLI/build use.
   */
  public async compileToHtmlAsync(root: ElementNode, options: CompileOptions = {}): Promise<string> {
    options.cancellationToken?.throwIfCancelled();
    this.beginRender(options);
    try {
      const title = escapeHtml(options.title || "Nova App");
      const state = { visited: 0 };
      const bodyHtml = await this.renderNodeAsync(
        root,
        options.componentResolver,
        0,
        options.cancellationToken,
        state,
        options.enableStudioBridge,
        options.state,
        options.props
      );
      options.cancellationToken?.throwIfCancelled();
      return this.wrapHtml(title, bodyHtml, options);
    } finally {
      this.endRender();
    }
  }

  private buildResponsiveCss(): string {
    const decls = this.activeResponsiveDecls;
    if (!decls || decls.size === 0) return "";
    const byBp = new Map<string, string[]>();
    for (const [key, list] of decls) {
      const sep = key.lastIndexOf("\u0001");
      if (sep < 0) continue;
      const selector = key.slice(0, sep);
      const bp = key.slice(sep + 1);
      const block = `[data-nv-r="${selector}"] { ${list.join("; ")} }`;
      const arr = byBp.get(bp) ?? [];
      arr.push(block);
      byBp.set(bp, arr);
    }
    const parts: string[] = [];
    const baseBlocks = byBp.get("base");
    if (baseBlocks && baseBlocks.length > 0) parts.push(baseBlocks.join("\n"));
    for (const bp of RESPONSIVE_BREAKPOINTS) {
      const blocks = byBp.get(bp);
      if (!blocks || blocks.length === 0) continue;
      parts.push(`@media ${RESPONSIVE_MEDIA[bp]} {\n${blocks.join("\n")}\n}`);
    }
    return parts.join("\n");
  }

  private wrapHtml(title: string, bodyHtml: string, options: CompileOptions): string {
    // The external library scripts (F-81): one tag per manifest entry, in the
    // head (the default) or at the end of the body. The src was validated by
    // the manifest (https or a root-relative path) and is escaped again here,
    // so the attribute cannot break out.
    let scriptsHeadHtml = "";
    let scriptsBodyHtml = "";
    for (const script of Array.isArray(options.scripts) ? options.scripts : []) {
      if (!script || typeof script.src !== "string") continue;
      const src = escapeHtml(script.src.trim());
      if (!src) continue;
      const attrs = [`src="${src}"`];
      if (script.async === true) attrs.push("async");
      if (script.defer === true) attrs.push("defer");
      if (typeof script.integrity === "string" && script.integrity) {
        attrs.push(`integrity="${escapeHtml(script.integrity)}"`);
      }
      if (typeof script.crossorigin === "string" && script.crossorigin) {
        attrs.push(`crossorigin="${escapeHtml(script.crossorigin)}"`);
      }
      const tag = `    <script ${attrs.join(" ")}></script>`;
      if (script.placement === "body") {
        scriptsBodyHtml += tag + "\n";
      } else {
        scriptsHeadHtml += tag + "\n";
      }
    }

    // F-67 v1: session replay. The runtime script is present on every page,
    // but it records only when the page carries this boot config (the project
    // enabled it through `settings.replay` or `--replay`) AND the visitor
    // consented. Without the config the runtime is inert by construction.
    const replayConfig =
      options.replay && options.replay.enabled === true
        ? { enabled: true, maxEvents: Number(options.replay.maxEvents ?? 400) }
        : null;
    const REPLAY_BOOT_SCRIPT = replayConfig
      ? `\n  <script>window.__NOVA_REPLAY__=${safeJsonForScript(replayConfig)};</script>`
      : "";

    // The dialog runtime: a dialog opens, it closes, it takes the focus
    // and it answers the Escape key.
    const dialogRuntime = bodyHtml.indexOf('data-nova-component="dialog"') >= 0
      ? `
    <script id="__nova_dialog_runtime">
      (() => {
        function __novaDialogs() {
          return Array.prototype.slice.call(document.querySelectorAll('[data-nova-dialog]'));
        }
        function __novaOpenDialog(id) {
          var el = document.querySelector('[data-nova-dialog="' + id + '"]');
          if (!el) return false;
          el.removeAttribute('hidden');
          el.setAttribute('data-nova-dialog-open', 'true');
          var focusable = el.querySelector('[data-nova-dialog-focus]');
          if (focusable && focusable.focus) {
            try { focusable.focus(); } catch (err) {}
          }
          return true;
        }
        function __novaCloseDialog(el) {
          if (!el) return;
          el.setAttribute('hidden', '');
          el.removeAttribute('data-nova-dialog-open');
        }
        // The actions: 'openDialog:<id>' and 'closeDialog:<id>'.
        // The dispatcher fires 'nova:action' on the window, so the listener
        // has to be there too - an event dispatched on the window does not
        // travel down to the document.
        window.addEventListener('nova:action', function (ev) {
          var action = ev && ev.detail ? ev.detail.action : null;
          if (!action || typeof action !== 'string') return;
          if (action.indexOf('openDialog:') === 0) {
            __novaOpenDialog(action.slice('openDialog:'.length));
          } else if (action.indexOf('closeDialog:') === 0) {
            var id = action.slice('closeDialog:'.length);
            var target = document.querySelector('[data-nova-dialog="' + id + '"]');
            __novaCloseDialog(target);
          }
        });
        // The close button and the backdrop.
        document.addEventListener('click', function (ev) {
          var closer = ev.target ? ev.target.closest('[data-nova-dialog-close]') : null;
          if (closer) {
            __novaCloseDialog(closer.closest('[data-nova-dialog]'));
            return;
          }
          var backdrop = ev.target ? ev.target.closest('[data-nova-dialog-backdrop]') : null;
          if (backdrop) {
            __novaCloseDialog(backdrop.closest('[data-nova-dialog]'));
          }
        });
        // The Escape key closes the open dialog.
        document.addEventListener('keydown', function (ev) {
          if (ev.key !== 'Escape') return;
          var open = document.querySelector('[data-nova-dialog-open]');
          if (open) __novaCloseDialog(open);
        });
        // A dialog that starts open.
        __novaDialogs().forEach(function (el) {
          if (el.getAttribute('data-nova-dialog-open') === 'true') {
            el.removeAttribute('hidden');
          }
        });
      })();
    </script>`
      : "";

    const liveReloadScript = options.enableLiveReload
      ? `
    <script id="__nova_live_reload">
      // Nova Event-Driven Hot Reload (zero idle CPU, no full-page reload).
      // On change we fetch the fresh preview and patch the live DOM in place,
      // preserving scroll position, focus and text selection.
      (function () {
        var evtSource = new EventSource('/__nova_live');
        var patching = false;
        var queued = false;

        function isInfra(n) {
          if (!n || n.nodeType !== 1) return false;
          var t = n.tagName;
          return t === 'SCRIPT' || t === 'STYLE' || t === 'LINK' || t === 'META' || t === 'TITLE' || t === 'BASE';
        }

        function keyOf(n) {
          if (!n || n.nodeType !== 1) return null;
          return n.getAttribute('data-nova-id') || n.id || null;
        }

        function saveState() {
          var ae = document.activeElement;
          var focus = null;
          if (ae && ae !== document.body && ae !== document.documentElement) {
            focus = {
              novaId: ae.getAttribute ? ae.getAttribute('data-nova-id') : null,
              domId: ae.id || null,
              selStart: typeof ae.selectionStart === 'number' ? ae.selectionStart : null,
              selEnd: typeof ae.selectionEnd === 'number' ? ae.selectionEnd : null,
              value: typeof ae.value === 'string' ? ae.value : null
            };
          }
          return { x: window.scrollX || window.pageXOffset || 0, y: window.scrollY || window.pageYOffset || 0, focus: focus };
        }

        function restoreState(state) {
          if (!state) return;
          window.scrollTo(state.x, state.y);
          var f = state.focus;
          if (!f) return;
          var el = null;
          if (f.novaId) el = document.querySelector('[data-nova-id="' + f.novaId + '"]');
          if (!el && f.domId) el = document.getElementById(f.domId);
          if (!el || !el.focus) return;
          try {
            if (f.value !== null && 'value' in el) el.value = f.value;
            el.focus({ preventScroll: true });
            if (f.selStart !== null && el.setSelectionRange) el.setSelectionRange(f.selStart, f.selEnd);
          } catch (e) {}
        }

        function syncAttributes(from, to) {
          var toAttrs = to.attributes;
          for (var i = 0; i < toAttrs.length; i++) {
            var a = toAttrs[i];
            if (from.getAttribute(a.name) !== a.value) from.setAttribute(a.name, a.value);
          }
          var fromAttrs = Array.prototype.slice.call(from.attributes);
          for (var j = 0; j < fromAttrs.length; j++) {
            if (!to.hasAttribute(fromAttrs[j].name)) from.removeAttribute(fromAttrs[j].name);
          }
        }

        function morphChildren(oldParent, newParent, firstInfra) {
          var oldNodes = Array.prototype.slice.call(oldParent.childNodes);
          var newNodes = Array.prototype.slice.call(newParent.childNodes);
          var oldByKey = new Map();
          for (var i = 0; i < oldNodes.length; i++) {
            var n = oldNodes[i];
            if (n.nodeType === 1) {
              var k = keyOf(n);
              if (k && !oldByKey.has(k)) oldByKey.set(k, n);
            }
          }
          var claimed = new Set();
          var plan = [];
          var oldPtr = 0;
          for (var a = 0; a < newNodes.length; a++) {
            var nn = newNodes[a];
            if (isInfra(nn)) continue;
            var match = null;
            if (nn.nodeType === 1) {
              var nk = keyOf(nn);
              if (nk && oldByKey.has(nk) && !claimed.has(oldByKey.get(nk))) match = oldByKey.get(nk);
            }
            if (!match) {
              while (oldPtr < oldNodes.length && (claimed.has(oldNodes[oldPtr]) || isInfra(oldNodes[oldPtr]) || oldNodes[oldPtr].nodeType !== nn.nodeType)) oldPtr++;
              if (oldPtr < oldNodes.length) { match = oldNodes[oldPtr]; oldPtr++; }
            }
            if (match) claimed.add(match);
            plan.push({ oldNode: match, newNode: nn });
          }
          function at(n) {
            while (n && isInfra(n) && n !== firstInfra) n = n.nextSibling;
            return n;
          }
          var cursor = at(oldParent.firstChild);
          for (var p = 0; p < plan.length; p++) {
            var step = plan[p];
            if (step.oldNode) {
              if (step.oldNode !== cursor) oldParent.insertBefore(step.oldNode, cursor);
              morphNode(step.oldNode, step.newNode);
              cursor = at(step.oldNode.nextSibling);
            } else {
              var imported = document.importNode(step.newNode, true);
              oldParent.insertBefore(imported, cursor);
              cursor = at(imported.nextSibling);
            }
          }
          for (var r = 0; r < oldNodes.length; r++) {
            if (!claimed.has(oldNodes[r]) && !isInfra(oldNodes[r])) oldNodes[r].remove();
          }
        }

        function morphNode(oldNode, newNode) {
          if (isInfra(newNode)) return;
          if (oldNode.nodeType !== newNode.nodeType || oldNode.nodeName !== newNode.nodeName) {
            oldNode.replaceWith(document.importNode(newNode, true));
            return;
          }
          if (oldNode.nodeType === 3) {
            if (oldNode.nodeValue !== newNode.nodeValue) oldNode.nodeValue = newNode.nodeValue;
            return;
          }
          if (oldNode.nodeType !== 1) return;
          syncAttributes(oldNode, newNode);
          var firstInfra = null;
          for (var f = oldNode.firstChild; f; f = f.nextSibling) {
            if (isInfra(f)) { firstInfra = f; break; }
          }
          morphChildren(oldNode, newNode, firstInfra);
        }

        // FLIP layout animation: an element that opts in with
        // data-nova-flip animates from its old position to its new one
        // when the DOM around it changes. The helper snapshots the rects,
        // runs the mutation, and animates the inverse delta back to
        // identity (First-Last-Invert-Play). Elements without the
        // attribute cost one querySelectorAll and nothing else.
        function __novaFlip(mutate) {
          var els = document.querySelectorAll('[data-nova-flip]');
          if (!els || els.length === 0) {
            if (mutate) mutate();
            return;
          }
          var first = new Map();
          for (var i = 0; i < els.length; i++) {
            if (els[i] && els[i].getBoundingClientRect) {
              try { first.set(els[i], els[i].getBoundingClientRect()); } catch (e) {}
            }
          }
          if (mutate) mutate();
          for (var j = 0; j < els.length; j++) {
            var el = els[j];
            var from = first.get(el);
            if (!from || !el.getBoundingClientRect || typeof el.animate !== 'function') continue;
            var to;
            try { to = el.getBoundingClientRect(); } catch (e) { continue; }
            var dx = (from.left || 0) - (to.left || 0);
            var dy = (from.top || 0) - (to.top || 0);
            if (Math.abs(dx) < 1 && Math.abs(dy) < 1) continue;
            try {
              el.animate(
                [{ transform: 'translate(' + dx + 'px, ' + dy + 'px)' }, { transform: 'translate(0px, 0px)' }],
                { duration: 300, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' }
              );
            } catch (e) {}
          }
        }
        window.__novaFlip = __novaFlip;

        function hotPatch() {
          if (patching) { queued = true; return; }
          patching = true;
          var state = saveState();
          fetch(location.href, { headers: { 'x-nova-hot': '1' }, cache: 'no-store' })
            .then(function (res) {
              if (!res.ok) throw new Error('HTTP ' + res.status);
              return res.text();
            })
            .then(function (html) {
              var next = new DOMParser().parseFromString(html, 'text/html');
              if (!next.body) throw new Error('No body in fresh preview');
              __novaFlip(function () { morphNode(document.body, next.body); });
              restoreState(state);
              try { window.dispatchEvent(new CustomEvent('nova:repatch')); } catch (e) {}
            })
            .catch(function () { window.location.reload(); })
            .then(function () {
              patching = false;
              if (queued) { queued = false; setTimeout(hotPatch, 0); }
            });
        }

        evtSource.onmessage = function (event) {
          if (event.data === 'reload') hotPatch();
        };

        // Nova Zero-GPU Throttle: Freeze animations & repaints when tab is backgrounded
        document.addEventListener('visibilitychange', function () {
          if (document.hidden) {
            document.body.classList.add('nova-paused');
          } else {
            document.body.classList.remove('nova-paused');
          }
        });
      })();
    </script>`
      : "";

    const studioBridgeScript = options.enableStudioBridge
      ? `
    <script id="__nova_studio_bridge">
      (() => {
        let selectedId = null;
        let localDraggedId = null;
        let parentDragActive = null;
        let activeDropTargetId = null;
        let activeDropPos = null;
        // GAP-SEC-04 Phase B: a preview in its own window/origin cannot use
        // window.parent; it talks to the Studio through the server relay.
        const standalone = window === window.parent;
        let relayEvents = null;

        function postToStudio(message) {
          if (standalone) {
            fetch("/__nova_preview/send", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ role: "preview", message: message }),
            }).catch(function () {});
            return;
          }
          try {
            window.parent.postMessage(message, "*");
          } catch (err) {}
        }

        const overlay = document.createElement("div");
        overlay.id = "__nova_select_overlay";
        overlay.style.cssText = "position:absolute;pointer-events:none;border:2px solid #3b82f6;background:rgba(59,130,246,0.12);z-index:999998;display:none;transition:all 0.08s ease-out;box-sizing:border-box;";
        document.documentElement.appendChild(overlay);

        const dropIndicator = document.createElement("div");
        dropIndicator.id = "__nova_drop_indicator";
        dropIndicator.style.cssText = "position:absolute;pointer-events:none;z-index:999999;display:none;transition:all 0.05s ease-out;box-sizing:border-box;";
        document.documentElement.appendChild(dropIndicator);

        function updateOverlay(id) {
          selectedId = id;
          if (!id) {
            overlay.style.display = "none";
            try { sessionStorage.removeItem("__nova_selected_id"); } catch {}
            return;
          }
          try { sessionStorage.setItem("__nova_selected_id", id); } catch {}
          const el = document.querySelector(\`[data-nova-id="\${id}"]\`);
          if (el) {
            const rect = el.getBoundingClientRect();
            overlay.style.display = "block";
            overlay.style.top = (rect.top + window.scrollY) + "px";
            overlay.style.left = (rect.left + window.scrollX) + "px";
            overlay.style.width = rect.width + "px";
            overlay.style.height = rect.height + "px";
          } else {
            overlay.style.display = "none";
          }
        }

        function findNovaTarget(el) {
          let curr = el;
          while (curr && curr !== document.body && curr !== document.documentElement) {
            const id = curr.getAttribute("data-nova-id");
            if (id) return { id, el: curr };
            curr = curr.parentElement;
          }
          return null;
        }

        function updateDropIndicator(el, pos) {
          if (!el || !pos) {
            dropIndicator.style.display = "none";
            return;
          }
          const rect = el.getBoundingClientRect();
          dropIndicator.style.display = "block";

          if (pos === "inside") {
            dropIndicator.style.top = (rect.top + window.scrollY) + "px";
            dropIndicator.style.left = (rect.left + window.scrollX) + "px";
            dropIndicator.style.width = rect.width + "px";
            dropIndicator.style.height = rect.height + "px";
            dropIndicator.style.border = "2px dashed #38bdf8";
            dropIndicator.style.background = "rgba(56, 189, 248, 0.16)";
            dropIndicator.style.boxShadow = "none";
            dropIndicator.style.borderRadius = "6px";
          } else if (pos === "before") {
            dropIndicator.style.top = (rect.top + window.scrollY - 2) + "px";
            dropIndicator.style.left = (rect.left + window.scrollX) + "px";
            dropIndicator.style.width = rect.width + "px";
            dropIndicator.style.height = "3px";
            dropIndicator.style.border = "none";
            dropIndicator.style.background = "#38bdf8";
            dropIndicator.style.boxShadow = "0 0 8px #38bdf8";
            dropIndicator.style.borderRadius = "2px";
          } else {
            dropIndicator.style.top = (rect.bottom + window.scrollY - 1) + "px";
            dropIndicator.style.left = (rect.left + window.scrollX) + "px";
            dropIndicator.style.width = rect.width + "px";
            dropIndicator.style.height = "3px";
            dropIndicator.style.border = "none";
            dropIndicator.style.background = "#38bdf8";
            dropIndicator.style.boxShadow = "0 0 8px #38bdf8";
            dropIndicator.style.borderRadius = "2px";
          }
        }

        // Restore selected element state across live reloads
        try {
          const savedId = sessionStorage.getItem("__nova_selected_id");
          if (savedId) {
            selectedId = savedId;
            if (document.readyState === "loading") {
              document.addEventListener("DOMContentLoaded", () => updateOverlay(savedId));
            } else {
              updateOverlay(savedId);
            }
          }
        } catch {}

        // Re-sync the selection overlay after an in-place hot patch (no full reload)
        window.addEventListener("nova:repatch", () => {
          if (selectedId) updateOverlay(selectedId);
        });

        window.addEventListener("click", (e) => {
          // The bridge only exists to report element selection up to the
          // Studio's parent frame. When the page is loaded directly (not in
          // the Studio's preview iframe) there is nothing to report, so the
          // click must flow normally: swallowing it here would stop every
          // plain click on the page (this runs in the capture phase, so it
          // would otherwise kill the click before the element's own listeners
          // and actions ever run).
          // In the Studio's separate preview window (its own origin) the relay
          // replaces the parent window; selection is reported through it.
          if (standalone && !relayEvents) return;
          // A form is interactive surface, not something to select. Let clicks
          // inside it reach inputs and the submit button so previews work.
          if (e.target && e.target.closest && e.target.closest("[data-nova-submit]")) return;
          let curr = e.target;
          while (curr && curr !== document.body && curr !== document.documentElement) {
            const id = curr.getAttribute("data-nova-id");
            if (id) {
              // An element that carries an action is a button, not a thing to
              // select: the author clicks it to see what it does. This handler runs
              // in the capture phase, so swallowing the click here would stop the
              // action before it ever fires. An island's (widget) content belongs
              // to the bundled TS, not to the canvas selection: clicks inside a
              // widget are the island's interactive surface.
              if (curr.hasAttribute("data-nova-action") || curr.hasAttribute("data-nova-submit") || curr.hasAttribute("data-nova-widget-src") || (curr.hasAttribute("data-nova-header-cell") && curr.closest && curr.closest("[data-nova-table-sort]"))) return;
              // While an element is being edited inline, clicks inside it
              // belong to the editor, not to selection.
              if (editingEl && (curr === editingEl || (editingEl.contains && editingEl.contains(curr)))) return;
              e.preventDefault();
              e.stopPropagation();
              updateOverlay(id);
              postToStudio({ type: "nova:select", id: id });
              return;
            }
            curr = curr.parentElement;
          }
        }, true);

        // ------------------------------------------------------------------
        // Canvas text editing (double-click to edit)
        //
        // A double-click on an element whose text is its own content (a text,
        // a heading, a button label, ...) turns that element into a
        // free-form editor. On blur or Enter the Studio gets a
        // "nova:text_change" message and writes it back as a set_attribute
        // operation, so undo, sync and source write-back all go through the
        // normal document pipeline.
        // ------------------------------------------------------------------
        let editingEl = null;
        let editingRestoreStyles = "";
        let editingOriginalText = "";

        function isTextEditableTag(tag) {
          return tag === "P" || /^H[1-6]$/.test(tag) || tag === "BUTTON" || tag === "A" || tag === "LABEL" || tag === "SPAN" || tag === "TD";
        }

        function commitInlineEdit() {
          const el = editingEl;
          if (!el) return;
          editingEl = null;
          const id = el.getAttribute("data-nova-id");
          const text = (el.innerText || el.textContent || "").replace(/\u00a0/g, " ").trim();
          el.removeAttribute("contenteditable");
          el.setAttribute("style", editingRestoreStyles);
          if (text === editingOriginalText) return;
          try {
            postToStudio({ type: "nova:text_change", id: id, key: el.tagName === "BUTTON" || el.tagName === "LABEL" ? "label" : "content", text: text, original: editingOriginalText });
          } catch (err) {}
        }

        function beginInlineEdit(el) {
          if (editingEl) commitInlineEdit();
          editingEl = el;
          editingRestoreStyles = el.getAttribute("style") || "";
          editingOriginalText = (el.innerText || el.textContent || "").replace(/\u00a0/g, " ").trim();
          el.setAttribute("contenteditable", "true");
          el.setAttribute("style", editingRestoreStyles + "; outline:2px dashed #38bdf8; outline-offset:2px; cursor:text;");
          el.focus();
          try {
            const range = document.createRange();
            range.selectNodeContents(el);
            const sel = window.getSelection();
            if (sel) { sel.removeAllRanges(); sel.addRange(range); }
          } catch (err) {}
        }

        document.addEventListener("dblclick", (e) => {
          let curr = e.target;
          while (curr && curr !== document.body && curr !== document.documentElement) {
            const id = curr.getAttribute && curr.getAttribute("data-nova-id");
            if (id) {
              if (curr.hasAttribute("data-nova-action") || curr.hasAttribute("data-nova-submit")) return;
              if (!isTextEditableTag(curr.tagName)) return;
              e.preventDefault();
              e.stopPropagation();
              updateOverlay(id);
              beginInlineEdit(curr);
              return;
            }
            curr = curr.parentElement;
          }
        }, true);

        document.addEventListener("keydown", (e) => {
          if (!editingEl) return;
          if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault();
            commitInlineEdit();
          } else if (e.key === "Escape") {
            e.preventDefault();
            const el = editingEl;
            editingEl = null;
            el.removeAttribute("contenteditable");
            el.setAttribute("style", editingRestoreStyles);
          }
        }, true);

        document.addEventListener("blur", () => {
          if (editingEl) commitInlineEdit();
        }, true);

        // Right-click context menu: report the target node + media state to the parent Studio.
        window.addEventListener("contextmenu", (e) => {
          const target = findNovaTarget(e.target);
          if (!target || !target.id) return;
          e.preventDefault();
          e.stopPropagation();
          updateOverlay(target.id);
          let currentTime = 0;
          let duration = 0;
          if (target.el && (target.el.tagName === "VIDEO" || target.el.tagName === "AUDIO")) {
            currentTime = target.el.currentTime || 0;
            duration = isFinite(target.el.duration) ? target.el.duration : 0;
          }
          postToStudio({
            type: "nova:contextmenu",
            id: target.id,
            x: e.clientX,
            y: e.clientY,
            currentTime: currentTime,
            duration: duration,
          });
        }, true);

        // Canvas drag-and-drop support
        function initDraggableElements() {
          const rootEl = document.body.firstElementChild;
          document.querySelectorAll("[data-nova-id]").forEach((el) => {
            if (el === rootEl) return;
            // An element that carries an action is a button, not a thing to
            // drag: the author clicks it in the Studio to see what it does.
            if (el.hasAttribute("data-nova-action") || el.hasAttribute("data-nova-submit")) return;
            el.setAttribute("draggable", "true");
          });
        }
        if (document.readyState === "loading") {
          document.addEventListener("DOMContentLoaded", initDraggableElements);
        } else {
          initDraggableElements();
        }

        document.addEventListener("dragstart", (e) => {
          const target = findNovaTarget(e.target);
          if (target && target.id) {
            localDraggedId = target.id;
            e.dataTransfer.setData("text/plain", target.id);
            e.dataTransfer.effectAllowed = "move";
            try {
              postToStudio({ type: "nova:canvas_drag_start", nodeId: target.id });
            } catch {}
          }
        });

        document.addEventListener("dragend", () => {
          localDraggedId = null;
          dropIndicator.style.display = "none";
          try {
            postToStudio({ type: "nova:canvas_drag_end" });
          } catch {}
        });

        document.addEventListener("dragover", (e) => {
          const target = findNovaTarget(e.target);
          if (!target || !target.id) return;

          // Prevent dropping on oneself or within one's own descendants
          if (localDraggedId) {
            if (target.id === localDraggedId || (target.el.closest && target.el.closest(\`[data-nova-id="\${localDraggedId}"]\`))) {
              dropIndicator.style.display = "none";
              activeDropTargetId = null;
              activeDropPos = null;
              return;
            }
          }

          e.preventDefault();
          e.dataTransfer.dropEffect = "move";

          const rect = target.el.getBoundingClientRect();
          const tag = (target.el.tagName || "").toLowerCase();
          const isContainer = target.el.hasAttribute("data-nova-component") || tag === "div" || tag === "section" || tag === "main";
          const relY = e.clientY - rect.top;
          const ratioY = rect.height > 0 ? relY / rect.height : 0.5;

          let pos = "after";
          if (isContainer && rect.height > 60 && ratioY > 0.25 && ratioY < 0.75) {
            pos = "inside";
          } else if (ratioY < 0.5) {
            pos = "before";
          }

          activeDropTargetId = target.id;
          activeDropPos = pos;
          updateDropIndicator(target.el, pos);
        });

        document.addEventListener("dragleave", (e) => {
          if (!e.relatedTarget || e.relatedTarget === document.documentElement) {
            dropIndicator.style.display = "none";
            activeDropTargetId = null;
            activeDropPos = null;
          }
        });

        document.addEventListener("drop", (e) => {
          e.preventDefault();
          e.stopPropagation();
          dropIndicator.style.display = "none";
          if (!activeDropTargetId || !activeDropPos) return;

          let dragPayload = parentDragActive;
          if (!dragPayload && localDraggedId) {
            dragPayload = { type: "node_move", nodeId: localDraggedId };
          }
          if (dragPayload) {
            postToStudio({
              type: "nova:canvas_drop",
              drag: dragPayload,
              targetId: activeDropTargetId,
              position: activeDropPos
            });
          }
          localDraggedId = null;
          activeDropTargetId = null;
          activeDropPos = null;
        });

        function handleCommand(data) {
          if (!data) return;
          if (data.type === "nova:highlight") {
            updateOverlay(data.id);
          } else if (data.type === "nova:parent_drag_start") {
            parentDragActive = data.drag;
          } else if (data.type === "nova:parent_drag_end") {
            parentDragActive = null;
            dropIndicator.style.display = "none";
          } else if (data.type === "nova:reload") {
            window.location.reload();
          } else if (data.type === "nova:navigate") {
            if (typeof data.route === "string" && data.route && data.route.indexOf("://") < 0) {
              window.location.href = data.route;
            }
          } else if (data.type === "nova:overflow_query") {
            let overX = false;
            let overY = false;
            try {
              overX = document.documentElement.scrollWidth > document.documentElement.clientWidth + 1;
              overY = document.documentElement.scrollHeight > document.documentElement.clientHeight + 1;
            } catch (err) {}
            postToStudio({ type: "nova:overflow_result", reqId: data.reqId, overX: overX, overY: overY });
          } else if (data.type === "nova:motion_scrub") {
            let styleEl = document.getElementById("__nova_motion_scrub");
            if (!styleEl) {
              styleEl = document.createElement("style");
              styleEl.id = "__nova_motion_scrub";
              document.head.appendChild(styleEl);
            }
            styleEl.textContent = String(data.css || "");
            if (window.__novaMotionScrubTimer) clearTimeout(window.__novaMotionScrubTimer);
            window.__novaMotionScrubTimer = setTimeout(function () {
              if (styleEl && styleEl.parentNode) styleEl.parentNode.removeChild(styleEl);
            }, 2500);
          } else if (data.type === "nova:motion_scrub_clear") {
            const current = document.getElementById("__nova_motion_scrub");
            if (current && current.parentNode) current.parentNode.removeChild(current);
          }
        }

        window.addEventListener("message", (e) => {
          if (e.origin !== window.location.origin) return;
          // GAP-SEC-04: the preview only listens to its parent (the Studio),
          // not to anything else that shares the origin.
          if (window.parent && e.source !== window.parent) return;
          handleCommand(e.data);
        });

        if (standalone) {
          try {
            relayEvents = new EventSource("/__nova_preview/events?role=preview");
            relayEvents.onmessage = function (event) {
              let data = null;
              try {
                data = JSON.parse(event.data);
              } catch (err) {
                return;
              }
              handleCommand(data);
            };
          } catch (err) {}
        }

        window.addEventListener("resize", () => {
          if (selectedId) updateOverlay(selectedId);
        });
        window.addEventListener("scroll", () => {
          if (selectedId) updateOverlay(selectedId);
        });

        // Notify parent studio that bridge is loaded and ready
        try {
          postToStudio({ type: "nova:bridge_ready", selectedId: selectedId });
        } catch {}
      })();
    </script>`
      : "";

    // F-82 islands: a page that carries a `widget` element boots its bundled
    // JS islands. Each module's default export is a mount function receiving
    // the bridge: { root, props, state, setState, action, onState }.
    // F-54: a `model` element is rewritten to a widget mount at bundle time,
    // so its marker counts here too.
    const islandsRuntimeScript = bodyHtml.indexOf("data-nova-widget-src") >= 0
      || bodyHtml.indexOf("data-nova-model-src") >= 0
      || bodyHtml.indexOf("data-nova-scene-props") >= 0
      ? `
    <script id="__nova_islands_runtime">
      (() => {
        function __novaIslandApi(root, mod) {
          var props = {};
          try { props = JSON.parse(root.getAttribute('data-nova-widget-props') || '{}'); } catch (err) {}
          var api = {
            root: root,
            props: props,
            getState: function (name) {
              return window.__nova_state ? window.__nova_state[name] : undefined;
            },
            setState: function (name, value) {
              if (typeof window.setNovaState === 'function') window.setNovaState(name, value);
              return value;
            },
            action: function (actionStr) {
              if (typeof window.__nova_eval_action === 'function') {
                return window.__nova_eval_action(String(actionStr));
              }
              window.dispatchEvent(new CustomEvent('nova:action', { detail: { action: String(actionStr), elementId: root.getAttribute('data-nova-id') } }));
            },
            onState: null
          };
          window.addEventListener('nova:state-changed', function (ev) {
            if (typeof api.onState === 'function') {
              try { api.onState(ev && ev.detail ? ev.detail : null); } catch (err) {}
            }
          });
          return api;
        }
        var mounts = Array.prototype.slice.call(document.querySelectorAll('[data-nova-widget-src]'));
        // F-11 partial hydration: an island declares when it wakes up via
        // its data-nova-widget-hydration attribute. "eager" (the default, and
        // anything unrecognized) mounts immediately; "idle" waits for a
        // browser idle slot and "visible" for the mount to enter the
        // viewport. The island's code - possibly a heavy WebGL bundle - is
        // not even imported before its strategy releases it.
        function hydrationOf(root) {
          return String(root.getAttribute('data-nova-widget-hydration') || 'eager').toLowerCase();
        }
        function wake(root) {
          var src = root.getAttribute('data-nova-widget-src');
          if (!src) return;
          // A bare 'assets/...' specifier is not a valid import, so it is
          // resolved against the page's base URI first.
          var specifier = void 0;
          try { specifier = new URL(src, document.baseURI).href; } catch (err) { specifier = src; }
          import(specifier).then(function (mod) {
            var mount = mod && (mod.default || mod.mount || mod.render);
            if (typeof mount !== 'function') return;
            var api = __novaIslandApi(root, mod);
            try { mount(api); } catch (err) { console.error('[nova-island]', src, err); }
          }, function (err) {
            console.error('[nova-island]', src, err);
          });
        }
        mounts.forEach(function (root) {
          var strategy = hydrationOf(root);
          if (strategy === 'visible') {
            if (typeof IntersectionObserver === 'function') {
              var observer = new IntersectionObserver(function (entries) {
                for (var i = 0; i < entries.length; i++) {
                  if (entries[i].isIntersecting) {
                    observer.disconnect();
                    wake(root);
                    return;
                  }
                }
              }, { rootMargin: '0px 0px 10% 0px' });
              observer.observe(root);
            } else {
              wake(root);
            }
            return;
          }
          if (strategy === 'idle') {
            if (typeof requestIdleCallback === 'function') {
              requestIdleCallback(function () { wake(root); });
            } else {
              setTimeout(function () { wake(root); }, 300);
            }
            return;
          }
          wake(root);
        });
      })();
    </script>`
      : "";

    // Motion-gap: Lottie/Rive integration. Any element carrying
    // `data-nova-lottie="assets/x.json"` or `data-nova-rive="assets/x.riv"`
    // lazy-loads the project's SELF-HOSTED vendor player from
    // /assets/vendor/... (never a CDN — CSP and privacy rule). A missing
    // vendor file dispatches `nova:lottie-missing` / `nova:rive-missing`
    // instead of failing silently.
    const mediaRuntimeScript = `
    <script id="__nova_media_runtime">
      (function () {
        function vendorMissing(kind) {
          try {
            window.dispatchEvent(new CustomEvent("nova:" + kind + "-missing", { detail: { kind: kind, src: "/assets/vendor/" + kind + ".js" } }));
          } catch (e) {}
          if (window.console && console.warn) console.warn("[nova] " + kind + " animation element found but /assets/vendor/" + kind + ".js is not served (self-host it in the assets folder).");
        }
        function loadVendor(kind, done, fail) {
          if (kind === "lottie" && typeof window.lottie !== "undefined") { done(); return; }
          if (kind === "rive" && typeof window.rive !== "undefined") { done(); return; }
          var el = document.createElement("script");
          el.src = "/assets/vendor/" + kind + ".js";
          el.async = true;
          el.onload = function () { done(); };
          el.onerror = function () { fail(); };
          (document.head || document.body).appendChild(el);
        }
        function playLotties(els) {
          for (var i = 0; i < els.length; i++) {
            var el = els[i];
            try {
              window.lottie.loadAnimation({
                container: el,
                renderer: "svg",
                loop: el.getAttribute("data-nova-lottie-loop") !== "false",
                autoplay: true,
                path: el.getAttribute("data-nova-lottie")
              });
            } catch (e) {}
          }
        }
        function playRives(els) {
          for (var i = 0; i < els.length; i++) {
            var el = els[i];
            try {
              var canvas = document.createElement("canvas");
              el.appendChild(canvas);
              var layout = new window.rive.Layout({ fit: window.rive.Fit.Cover });
              new window.rive.Rive({ src: el.getAttribute("data-nova-rive"), canvas: canvas, layout: layout, autoplay: true });
            } catch (e) {}
          }
        }
        function boot() {
          var lotties = document.querySelectorAll("[data-nova-lottie]");
          var rives = document.querySelectorAll("[data-nova-rive]");
          if (lotties.length) {
            loadVendor("lottie", function () { playLotties(lotties); }, function () { vendorMissing("lottie"); });
          }
          if (rives.length) {
            loadVendor("rive", function () { playRives(rives); }, function () { vendorMissing("rive"); });
          }
        }
        if (document.readyState === "loading") {
          document.addEventListener("DOMContentLoaded", boot);
        } else {
          boot();
        }
      })();
    </script>`;

    const hasStores = Boolean(options.stores && Object.keys(options.stores).length > 0);
    const hasReactivity = Boolean(
      options.enableReactivity ||
      hasStores ||
      (options.state && Object.keys(options.state).length > 0)
    );
    const reactivityScript = hasReactivity
      ? `
    <script id="__nova_reactivity">
      (() => {
        window.__nova_state = Object.assign({}, ${safeJsonForScript(initialStoreValues(options.stores))}, ${safeJsonForScript(options.state || {})});

        // ------------------------------------------------------------------
        // Data sources
        // ------------------------------------------------------------------
        // A state declared as 'state orders = load("/api/orders")' is fetched
        // when the page starts and kept as { loading, data, error }. The
        // page can therefore show a loading state, the data and an error
        // without the page being rebuilt.
        // ------------------------------------------------------------------
        // The query cache
        // ------------------------------------------------------------------
        // A data source is cached by its URL: two states that load the same
        // URL share one request, a cached value is served at once and
        // refreshed in the background, a request is cancelled when it is
        // replaced, and a failed request is retried with a backoff.
        var __novaCache = {};
        var __novaLoadUrls = {};
        var __novaLoadMoreBusy = {};
        var __novaRetryLimit = 3;
        var __novaStaleMs = 30000;

        function __novaCacheEntry(url) {
          var entry = __novaCache[url];
          if (!entry) {
            entry = __novaCache[url] = { data: undefined, error: null, at: 0, promise: null, controller: null, keys: {} };
          }
          return entry;
        }

        function __novaCursorOf(data) {
          if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
          var cursor = data.nextCursor;
          if (cursor === undefined) cursor = data.next_cursor;
          if (cursor === undefined) cursor = data.next;
          if (cursor === undefined) cursor = data.cursor;
          return cursor === undefined ? null : cursor;
        }

        function __novaRowsOf(data) {
          if (Array.isArray(data)) return data;
          if (!data || typeof data !== 'object') return [];
          if (Array.isArray(data.rows)) return data.rows;
          if (Array.isArray(data.items)) return data.items;
          if (Array.isArray(data.data)) return data.data;
          return [];
        }

        function __novaWithRows(data, items, nextCursor) {
          if (Array.isArray(data)) return data.concat(items);
          if (data && typeof data === 'object') {
            var merged = Object.assign({}, data);
            var key = Array.isArray(data.rows) ? 'rows' : Array.isArray(data.items) ? 'items' : Array.isArray(data.data) ? 'data' : 'rows';
            merged[key] = (Array.isArray(data[key]) ? data[key] : []).concat(items);
            merged.nextCursor = nextCursor;
            return merged;
          }
          return items;
        }

        function __novaStateOf(url, key, loading, data, error) {
          var entry = __novaCacheEntry(url);
          return {
            loading: loading,
            data: data,
            error: error,
            contractViolation: entry.violation || null,
            nextCursor: __novaCursorOf(data),
            refresh: function() { __novaFetch(url, key, 0, true); },
          };
        }

        // Every state that uses the URL is updated together.
        function __novaPublish(url, loading, data, error) {
          var entry = __novaCacheEntry(url);
          entry.data = data;
          entry.error = error;
          entry.at = Date.now();
          for (var key in entry.keys) {
            window.setNovaState(key, __novaStateOf(url, key, loading, data, error), true, 'load ' + url);
          }
        }

        // ------------------------------------------------------------------
        // The API contract (F-19)
        // ------------------------------------------------------------------
        // The contract says what each endpoint returns. Every answer is
        // checked against it, so a backend that changed its shape is reported
        // instead of quietly breaking the page.
        var __novaContract = ${safeJsonForScript(options.contract ?? null)};

        // The path a URL is routed on: the pathname, without the scheme, the
        // host, the query string or the fragment.
        function __novaUrlPath(url) {
          var rest = String(url);
          var scheme = rest.indexOf('://');
          if (scheme !== -1) {
            rest = rest.slice(scheme + 3);
            var slash = rest.indexOf('/');
            rest = slash === -1 ? '/' : rest.slice(slash);
          }
          var withoutFragment = rest.split('#')[0];
          var withoutQuery = withoutFragment.split('?')[0];
          return withoutQuery === '' ? '/' : withoutQuery;
        }

        function __novaContractPath(pattern, actual) {
          if (pattern === actual) return true;
          var expected = pattern.split('/');
          var got = actual.split('/');
          if (expected.length !== got.length) return false;
          for (var i = 0; i < expected.length; i++) {
            var part = expected[i] || '';
            if (part.charAt(0) === '{' && part.charAt(part.length - 1) === '}') {
              if (!(got[i] || '')) return false;
              continue;
            }
            if (part !== (got[i] || '')) return false;
          }
          return true;
        }

        function __novaContractEndpoint(url) {
          if (!__novaContract || !__novaContract.endpoints) return null;
          var path = __novaUrlPath(url);
          for (var name in __novaContract.endpoints) {
            var endpoint = __novaContract.endpoints[name];
            if (endpoint && __novaContractPath(endpoint.path, path)) return endpoint;
          }
          return null;
        }

        // The checker is the same code the CLI uses, embedded by value so the
        // page and the build never disagree about what the contract means.
        var __novaValidate = ${canonicalEmbeddedFnSource(validateNovaValue)};

        function __novaCheckContract(url, data) {
          if (!__novaContract || !__novaContract.schemas) return null;
          var endpoint = __novaContractEndpoint(url);
          if (!endpoint || !endpoint.response) return null;
          var problem = __novaValidate(data, endpoint.response, '', __novaContract.schemas);
          if (!problem) return null;
          var violation = {
            code: '${DiagnosticCodes.RUN_CONTRACT_VIOLATION}',
            url: url,
            endpoint: endpoint.path,
            message: 'The response from ' + url + ' does not match the contract: ' + problem,
            detail: problem
          };
          window.dispatchEvent(new CustomEvent('nova:contract-violation', { detail: violation, bubbles: true }));
          return violation;
        }

        function __novaFetch(url, key, attempt, force) {
          var entry = __novaCacheEntry(url);
          entry.keys[key] = true;

          // A plugin data source, load("plugin:pkg.op"), is not a GET of a
          // project endpoint: it POSTs to the plugin call endpoint, which
          // runs the plugin's op in its sandboxed worker and answers
          // { success, value } or { success, error }. The page still only
          // ever sees JSON — the worker boundary is not crossed.
          if (url.indexOf('plugin:') === 0) {
            var recipe = url.slice('plugin:'.length);
            var separator = recipe.indexOf('.');
            var pkg = separator === -1 ? recipe : recipe.slice(0, separator);
            var operation = separator === -1 ? '' : recipe.slice(separator + 1);
            entry.promise = fetch('/__nova_api/plugin/call', {
              method: 'POST',
              headers: { accept: 'application/json', 'content-type': 'application/json' },
              credentials: 'same-origin',
              body: JSON.stringify({ package: pkg, operation: operation, args: {} })
            })
              .then(function(res) {
                if (!res.ok) {
                  var statusErr = new Error('The plugin call ' + url + ' failed with status ' + res.status + '.');
                  statusErr.status = res.status;
                  throw statusErr;
                }
                return res.json();
              })
              .then(function(answer) {
                if (!answer || answer.success !== true) {
                  var refused = new Error((answer && answer.error) || ('The plugin call ' + url + ' failed.'));
                  refused.status = 400;
                  throw refused;
                }
                // A plugin's value carries no project-contract guarantee; skip the check.
                entry.controller = null;
                __novaPublish(url, false, answer.value, null);
              })
              .catch(function(err) {
                if (err && err.name === 'AbortError') return;
                entry.controller = null;
                __novaPublish(url, false, null, err && err.message ? err.message : String(err));
              });
            return entry.promise;
          }

          // A request that is replaced is cancelled.
          if (entry.controller) {
            try { entry.controller.abort(); } catch (e) {}
          }
          var controller = typeof AbortController === 'function' ? new AbortController() : null;
          entry.controller = controller;

          if (attempt === 0) {
            __novaPublish(url, true, entry.data === undefined ? null : entry.data, null);
          }

          var options = { headers: { accept: 'application/json' }, credentials: 'same-origin' };
          if (controller) options.signal = controller.signal;

          entry.promise = fetch(url, options)
            .then(function(res) {
              if (!res.ok) {
                var err = new Error('The request to ' + url + ' failed with status ' + res.status + '.');
                err.status = res.status;
                // A server error is worth retrying; a client error is not.
                err.retryable = res.status >= 500;
                throw err;
              }
              return res.json();
            })
            .then(function(data) {
              var violation = __novaCheckContract(url, data);
              var entry = __novaCacheEntry(url);
              entry.violation = violation;
              __novaPublish(url, false, data, null);
            })
            .catch(function(err) {
              if (err && err.name === 'AbortError') return;
              if (err && err.retryable && attempt < __novaRetryLimit) {
                var delay = Math.min(8000, 300 * Math.pow(2, attempt));
                setTimeout(function() { __novaFetch(url, key, attempt + 1, force); }, delay);
                return;
              }
              __novaPublish(url, false, null, err && err.message ? err.message : String(err));
            });
          return entry.promise;
        }

        function __novaLoadMore(key, url) {
          if (!key || !window.__nova_state[key]) return false;
          if (__novaLoadMoreBusy[key]) return false;
          var current = window.__nova_state[key];
          var cursor = current.nextCursor;
          if (cursor === undefined || cursor === null) cursor = __novaCursorOf(current.data);
          if (cursor === undefined || cursor === null || cursor === '') return false;
          var base = url || __novaLoadUrls[key] || '';
          if (!base) return false;
          // A plugin data source answers one value; it is not paginated.
          if (base.indexOf('plugin:') === 0) return false;
          if (base.indexOf('http://') !== 0 && base.indexOf('https://') !== 0 && base.charAt(0) !== '/') return false;
          var target = base.indexOf('{cursor}') !== -1
            ? base.split('{cursor}').join(encodeURIComponent(String(cursor)))
            : base + (base.indexOf('?') === -1 ? '?' : '&') + 'cursor=' + encodeURIComponent(String(cursor));

          __novaLoadMoreBusy[key] = true;
          window.setNovaState(key, Object.assign({}, current, {
            loading: false,
            loadingMore: true,
            error: null,
          }), true, 'loadMore ' + target);

          fetch(target, {
            headers: { accept: 'application/json' },
            credentials: 'same-origin',
          })
            .then(function(res) {
              if (!res.ok) {
                var err = new Error('The request to ' + target + ' failed with status ' + res.status + '.');
                err.status = res.status;
                throw err;
              }
              return res.json();
            })
            .then(function(data) {
              var merged = __novaWithRows(current.data, __novaRowsOf(data), __novaCursorOf(data));
              var cacheUrl = __novaLoadUrls[key] || base;
              var entry = __novaCacheEntry(cacheUrl);
              entry.data = merged;
              entry.error = null;
              entry.at = Date.now();
              __novaPublish(cacheUrl, false, merged, null);
              if (!entry.keys[key]) {
                window.setNovaState(key, __novaStateOf(cacheUrl, key, false, merged, null), true, 'loadMore ' + target);
              }
            })
            .catch(function(err) {
              window.setNovaState(key, Object.assign({}, window.__nova_state[key], {
                loading: false,
                loadingMore: false,
                error: err && err.message ? err.message : String(err),
              }), true, 'loadMore ' + target);
            })
            .then(function() {
              delete __novaLoadMoreBusy[key];
            });
          return true;
        }

        // Form validation. A form with validate: "errors" keeps a map of
        // field name -> message in that state key; the same validation also
        // blocks a submit even when the form has no state key.
        function __novaFormFields(form) {
          if (!form || typeof form.querySelectorAll !== 'function') return [];
          var all = form.querySelectorAll('input, textarea, select');
          var fields = [];
          for (var i = 0; i < all.length; i++) {
            var field = all[i];
            var type = (field.type || '').toString().toLowerCase();
            if (type === 'submit' || type === 'button' || type === 'reset' || type === 'image') continue;
            if (field.disabled) continue;
            fields.push(field);
          }
          return fields;
        }

        function __novaFieldKey(field) {
          if (!field || typeof field.getAttribute !== 'function') return '';
          var name = field.getAttribute('name');
          if (!name) name = field.getAttribute('data-nova-model');
          if (!name) name = field.id || '';
          return name || '';
        }

        function __novaFieldMessage(field) {
          if (field.validationMessage) return field.validationMessage;
          var validity = field.validity || {};
          if (validity.valueMissing) return 'This field is required.';
          if (validity.typeMismatch) return 'Enter a valid value.';
          if (validity.patternMismatch) return 'Use the requested format.';
          if (validity.tooShort) return 'This value is too short.';
          if (validity.tooLong) return 'This value is too long.';
          if (validity.rangeUnderflow) return 'This value is too small.';
          if (validity.rangeOverflow) return 'This value is too large.';
          if (validity.stepMismatch) return 'Enter a valid step.';
          if (validity.badInput) return 'Enter a valid number.';
          return 'This field is invalid.';
        }

        function __novaValidateForm(form) {
          var fields = __novaFormFields(form);
          var errors = {};
          var invalid = [];
          var firstInvalid = null;
          for (var i = 0; i < fields.length; i++) {
            var field = fields[i];
            var valid = true;
            if (typeof field.checkValidity === 'function') {
              try { valid = field.checkValidity(); } catch (e) { valid = true; }
            }
            if (valid) {
              if (typeof field.removeAttribute === 'function') {
                field.removeAttribute('aria-invalid');
                field.removeAttribute('data-nova-invalid');
              }
              continue;
            }
            var key = __novaFieldKey(field);
            var message = __novaFieldMessage(field);
            if (key) errors[key] = message;
            invalid.push({ name: key, message: message });
            if (!firstInvalid) firstInvalid = field;
            if (typeof field.setAttribute === 'function') {
              field.setAttribute('aria-invalid', 'true');
              field.setAttribute('data-nova-invalid', 'true');
            }
          }
          var stateKey = form && typeof form.getAttribute === 'function' ? form.getAttribute('data-nova-validate') : '';
          if (stateKey) window.setNovaState(stateKey, errors, false, 'validate ' + stateKey);
          return { valid: invalid.length === 0, errors: errors, invalid: invalid, firstInvalid: firstInvalid };
        }

        function __novaValidateEvent(event) {
          var field = event && event.target ? event.target : null;
          if (!field || typeof field.closest !== 'function') return;
          var form = field.closest('form[data-nova-validate]');
          if (form) __novaValidateForm(form);
        }

        function __novaClone(value) {
          try { return JSON.parse(JSON.stringify(value)); } catch (e) { return value; }
        }

        // ------------------------------------------------------------------
        // Offline and queued writes (F-22)
        // ------------------------------------------------------------------
        // A write that cannot reach the network is not lost: it is queued
        // and sent when the browser is back online.
        var __novaWriteQueue = [];
        var __novaQueueKey = 'nova:write-queue';

        function __novaIsOffline() {
          try {
            return !!(window.navigator && window.navigator.onLine === false);
          } catch (e) {
            return false;
          }
        }

        function __novaQueueStore() {
          try {
            if (!window.localStorage) return;
            window.localStorage.setItem(__novaQueueKey, JSON.stringify(__novaWriteQueue));
          } catch (e) {}
        }

        function __novaQueueLoad() {
          try {
            if (!window.localStorage) return;
            var raw = window.localStorage.getItem(__novaQueueKey);
            if (!raw) return;
            var parsed = JSON.parse(raw);
            if (Array.isArray(parsed)) __novaWriteQueue = parsed;
          } catch (e) {}
        }

        function __novaQueueWrite(url, body, method) {
          __novaWriteQueue.push({ url: url, body: body, method: method || 'POST', at: Date.now() });
          __novaQueueStore();
          window.dispatchEvent(new CustomEvent('nova:write-queued', {
            detail: {
              code: '${DiagnosticCodes.RUN_WRITE_QUEUED}',
              url: url,
              queued: __novaWriteQueue.length,
              offline: __novaIsOffline()
            },
            bubbles: true
          }));
          return true;
        }

        function __novaSendQueued(entry) {
          return fetch(entry.url, {
            method: entry.method || 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            credentials: 'same-origin',
            body: entry.body
          }).then(function(res) {
            return { ok: !!res && res.ok, status: res ? res.status : 0 };
          });
        }

        // The queue is flushed when the browser is back online.
        window.__nova_flush_queue = function() {
          if (__novaWriteQueue.length === 0) return 0;
          if (__novaIsOffline()) return 0;
          var pending = __novaWriteQueue.slice();
          __novaWriteQueue = [];
          __novaQueueStore();
          var flushed = 0;
          var chain = Promise.resolve();
          for (var i = 0; i < pending.length; i++) {
            (function(entry) {
              chain = chain.then(function() {
                return __novaSendQueued(entry).then(function(result) {
                  if (!result.ok) {
                    // The server is still refusing it: keep the write queued.
                    __novaWriteQueue.push(entry);
                    __novaQueueStore();
                    window.dispatchEvent(new CustomEvent('nova:write-failed', {
                      detail: { url: entry.url, status: result.status },
                      bubbles: true
                    }));
                    return;
                  }
                  flushed++;
                  window.dispatchEvent(new CustomEvent('nova:write-replayed', {
                    detail: { url: entry.url },
                    bubbles: true
                  }));
                }).catch(function() {
                  __novaWriteQueue.push(entry);
                  __novaQueueStore();
                });
              });
            })(pending[i]);
          }
          return pending.length;
        };

        if (window.addEventListener) {
          window.addEventListener('online', function() {
            window.dispatchEvent(new CustomEvent('nova:online', { detail: {}, bubbles: true }));
            window.__nova_flush_queue();
          });
          window.addEventListener('offline', function() {
            window.dispatchEvent(new CustomEvent('nova:offline', { detail: {}, bubbles: true }));
          });
        }
        __novaQueueLoad();

        // Optimistic update: optimistic(key, value, "/api/...") writes the
        // value first, then rolls it back when the server refuses the write.
        function __novaOptimistic(key, value, url) {
          if (!key || !url) return false;
          if (url.indexOf('http://') !== 0 && url.indexOf('https://') !== 0 && url.charAt(0) !== '/') return false;
          var previous = __novaClone(window.__nova_state[key]);
          var next = __novaClone(value);
          window.setNovaState(key, next, false, 'optimistic ' + url);
          var body = null;
          try { body = JSON.stringify(next); } catch (e) { body = JSON.stringify({ value: next }); }
          if (__novaIsOffline()) {
            // The browser knows it is offline: the write waits in the queue.
            __novaQueueWrite(url, body, 'POST');
            return true;
          }
          fetch(url, {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            credentials: 'same-origin',
            body: body
          })
            .then(function(res) {
              if (!res.ok) {
                var err = new Error('The request to ' + url + ' failed with status ' + res.status + '.');
                err.status = res.status;
                throw err;
              }
              if (typeof res.text === 'function') return res.text();
              if (typeof res.json === 'function') return res.json();
              return null;
            })
            .then(function(data) {
              if (typeof data === 'string' && data) {
                try { data = JSON.parse(data); } catch (e) { data = null; }
              }
              if (data && typeof data === 'object' && data.ok === false) {
                throw new Error(data.error || 'The server refused the update.');
              }
              window.dispatchEvent(new CustomEvent('nova:optimistic-commit', {
                detail: { key: key, value: next, previous: previous, url: url, data: data },
                bubbles: true
              }));
            })
            .catch(function(err) {
              // A failure without a status is the network: the write is
              // queued rather than rolled back.
              if (!err || err.status === undefined) {
                __novaQueueWrite(url, body, 'POST');
                return;
              }
              window.setNovaState(key, previous, false, 'optimistic rollback ' + url);
              window.dispatchEvent(new CustomEvent('nova:optimistic-rollback', {
                detail: {
                  key: key,
                  value: previous,
                  optimistic: next,
                  url: url,
                  error: err && err.message ? err.message : String(err)
                },
                bubbles: true
              }));
            });
          return true;
        }

        window.__nova_load = function(url, key) {
          __novaLoadUrls[key] = url;
          var entry = __novaCacheEntry(url);
          entry.keys[key] = true;

          // A cached value is served at once; it is refreshed in the
          // background when it has gone stale.
          var hasData = entry.data !== undefined;
          var stale = !hasData || (Date.now() - entry.at) > __novaStaleMs;
          if (stale) {
            __novaFetch(url, key, 0, false);
          }
          return __novaStateOf(url, key, !hasData, hasData ? entry.data : null, entry.error);
        };

        window.__nova_load_more = __novaLoadMore;

        // ------------------------------------------------------------------
        // Client-side routing
        // ------------------------------------------------------------------
        // The compiler emits every route's markup as a template (or, in a
        // split build, as a file the runtime fetches), so the app switches
        // the route without a reload: the query cache - and with it the data
        // that was already fetched - survives the navigation.
        function __novaRouteHolder() {
          var holder = document.querySelector('[data-nova-route-templates]');
          if (holder) return holder;
          var templates = Array.prototype.slice.call(
            document.querySelectorAll('template[data-nova-route]')
          );
          if (!templates.length) return null;
          holder = document.createElement('div');
          holder.setAttribute('data-nova-route-templates', '');
          holder.style.display = 'none';
          while (templates.length) holder.appendChild(templates.shift());
          document.body.appendChild(holder);
          return holder;
        }

        // The fetched fragments of a split build, kept for the session.
        window.__nova_fragments = {};
        var __novaNavToken = 0;

        // The route's own state: keys the page has not seen yet are seeded,
        // so a binding in the route has a value, and its data sources start
        // through the query cache (a repeat visit is served from the cache).
        function __novaApplyRouteState(info) {
          var state = (info && info.state) || {};
          for (var key in state) {
            if (!Object.prototype.hasOwnProperty.call(window.__nova_state, key)) {
              // A copy: the page mutates its own state, not the route table.
              window.__nova_state[key] = __novaClone(state[key]);
            }
          }
          var loads = (info && info.loads) || {};
          for (var loadKey in loads) {
            window.__nova_state[loadKey] = window.__nova_load(loads[loadKey], loadKey);
          }
        }

        function __novaSwapRoute(route, html, info, push) {
          __novaApplyRouteState(info);
          // View transitions: when the browser supports them, the whole swap
          // (DOM replacement, runtime parts, bindings) runs inside the
          // transition, so the old and the new route cross-fade and shared
          // elements can animate. Without support the swap is synchronous,
          // exactly as it always was.
          var apply = function() {
            var holder = __novaRouteHolder();
            var content = document.createElement('div');
            content.setAttribute('data-nova-route-content', '');
            content.innerHTML = html;
            var body = document.body;
            var keep = [];
            for (var i = 0; i < body.children.length; i++) {
              var child = body.children[i];
              if (child === holder) continue;
              // The runtime scripts have to survive the swap.
              if (child.tagName === 'SCRIPT') {
                keep.push(child);
                continue;
              }
            }
            body.innerHTML = '';
            if (holder) body.appendChild(holder);
            for (var j = 0; j < keep.length; j++) body.appendChild(keep[j]);
            body.appendChild(content);

            if (push !== false && window.history && window.history.pushState) {
              window.history.pushState({ route: route }, '', route);
            }
            // The route's runtime parts (branches, repeats, bindings) follow
            // the state, the same way the first page's do.
            try { __novaApplyRuntimeParts(content); } catch (e) {}
            try { __novaRefreshBindings(content, undefined); } catch (e) {}
            window.dispatchEvent(new CustomEvent('nova:navigated', {
              detail: { route: route },
              bubbles: true
            }));
          };
          if (typeof document.startViewTransition === 'function') {
            document.startViewTransition(apply);
          } else {
            apply();
          }
        }

        window.__nova_navigate = function(route, push) {
          var info = (window.__nova_routes || {})[route];
          var tpl = document.querySelector('template[data-nova-route="' + route + '"]');
          if (!tpl && !(info && info.src)) {
            window.location.href = route;
            return;
          }
          if (tpl) {
            __novaSwapRoute(route, tpl.innerHTML, info, push);
            return;
          }
          // A split build: the route is a file, fetched once and kept.
          var cached = window.__nova_fragments[route];
          if (typeof cached === 'string') {
            __novaSwapRoute(route, cached, info, push);
            return;
          }
          var token = ++__novaNavToken;
          fetch(info.src)
            .then(function(res) {
              if (!res.ok) throw new Error('The route ' + route + ' failed with status ' + res.status + '.');
              return res.text();
            })
            .then(function(text) {
              if (token !== __novaNavToken) return;
              window.__nova_fragments[route] = text;
              __novaSwapRoute(route, text, info, push);
            })
            .catch(function() {
              // The fragment could not be fetched: a full navigation gets it.
              if (token === __novaNavToken) window.location.href = route;
            });
        };

        // The capture phase, like the Studio's element picker: the picker
        // stops the propagation, and a bubble-phase handler would never run.
        document.addEventListener('click', function(event) {
          var target = event.target;
          var link = target && target.closest ? target.closest('a[href]') : null;
          if (!link) return;
          if (link.getAttribute('target')) return;
          var href = link.getAttribute('href') || '';
          if (href.charAt(0) !== '/') return;
          var info = (window.__nova_routes || {})[href];
          if (!info && !document.querySelector('template[data-nova-route="' + href + '"]')) return;
          event.preventDefault();
          window.__nova_navigate(href, true);
        }, true);

        // The prefetch: hovering a link warms the cache for the route (its
        // fragment and its data), so both are there when the route appears.
        function __novaPrefetchRoute(href) {
          var info = (window.__nova_routes || {})[href];
          if (!info) return;
          if (info.src && window.__nova_fragments[href] === undefined) {
            fetch(info.src)
              .then(function(res) { return res.ok ? res.text() : null; })
              .then(function(text) {
                if (typeof text === 'string') window.__nova_fragments[href] = text;
              })
              .catch(function() {});
          }
          var loads = info.loads || {};
          for (var key in loads) {
            window.__nova_prefetch(loads[key]);
          }
        }

        document.addEventListener('pointerover', function(event) {
          var target = event.target;
          var link = target && target.closest ? target.closest('a[href]') : null;
          if (!link) return;
          var href = link.getAttribute('href') || '';
          if (href.charAt(0) !== '/') return;
          __novaPrefetchRoute(href);
        }, { passive: true });

        document.addEventListener('focusin', function(event) {
          var target = event.target;
          var link = target && target.closest ? target.closest('a[href]') : null;
          if (!link) return;
          var href = link.getAttribute('href') || '';
          if (href.charAt(0) !== '/') return;
          __novaPrefetchRoute(href);
        }, { passive: true });

        window.addEventListener('popstate', function() {
          window.__nova_navigate(window.location.pathname, false);
        });

        // Warm the cache for a URL without a state of its own - the route
        // prefetching uses it.
        window.__nova_prefetch = function(url) {
          var entry = __novaCacheEntry(url);
          if (entry.data !== undefined) return;
          __novaFetch(url, '__prefetch__', 0, false);
        };

        // ------------------------------------------------------------------
        // Invalidation and real-time (F-21)
        // ------------------------------------------------------------------
        // A query is invalidated by its URL: the cached value is dropped and
        // every state that uses it is fetched again. The events of a stream
        // name the queries they invalidate, so the page refreshes itself.
        window.__nova_invalidate = function(urls) {
          var list = Array.isArray(urls) ? urls : [urls];
          var refreshed = [];
          for (var i = 0; i < list.length; i++) {
            var target = String(list[i] || '');
            if (!target) continue;
            // The cache is keyed by the full URL, so the queries are matched
            // by their path: '/api/orders' invalidates the query of
            // 'https://api.example.com/api/orders' too.
            var targetPath = __novaUrlPath(target);
            var matched = [];
            for (var url in __novaCache) {
              if (url === target || __novaUrlPath(url) === targetPath) matched.push(url);
            }
            for (var m = 0; m < matched.length; m++) {
              var entry = __novaCacheEntry(matched[m]);
              entry.data = undefined;
              entry.error = null;
              entry.at = 0;
              for (var key in entry.keys) {
                __novaFetch(matched[m], key, 0, true);
              }
              refreshed.push(matched[m]);
            }
          }
          window.dispatchEvent(new CustomEvent('nova:invalidated', {
            detail: { urls: refreshed },
            bubbles: true
          }));
          return refreshed;
        };

        function __novaInvalidateFromEvent(stream, raw) {
          var names = null;
          if (raw && typeof raw === 'object') {
            if (Array.isArray(raw.invalidate)) names = raw.invalidate;
            else if (typeof raw.invalidate === 'string') names = [raw.invalidate];
            else if (typeof raw.url === 'string') names = [raw.url];
          }
          if (!names && stream && Array.isArray(stream.invalidates)) names = stream.invalidates;
          if (!names || names.length === 0) return [];
          return window.__nova_invalidate(names);
        }

        function __novaConnectStreams() {
          var config = ${safeJsonForScript(options.realtime ?? null)};
          if (!config || !Array.isArray(config.streams) || config.streams.length === 0) return;
          if (typeof EventSource !== 'function') return;
          for (var i = 0; i < config.streams.length; i++) {
            (function(stream) {
              if (!stream || !stream.url) return;
              var source;
              try {
                source = new EventSource(stream.url);
              } catch (e) {
                return;
              }
              source.addEventListener('message', function(event) {
                var payload = null;
                try {
                  payload = JSON.parse(event.data);
                } catch (e) {
                  payload = event.data;
                }
                __novaInvalidateFromEvent(stream, payload);
              });
              source.addEventListener('error', function() {
                window.dispatchEvent(new CustomEvent('nova:stream-error', {
                  detail: { url: stream.url },
                  bubbles: true
                }));
              });
              window.__nova_streams = window.__nova_streams || [];
              window.__nova_streams.push(source);
            })(config.streams[i]);
          }
        }

        function __novaSafeAttrValue(prop, value) {
          var p = String(prop).toLowerCase();
          if (p.indexOf('on') === 0) return '';
          var s = String(value);
          var urlAttrs = ['href','src','action','formaction','poster','data','background','cite','xlink:href','codebase'];
          if (urlAttrs.indexOf(p) !== -1) {
            var norm = s.replace(/[\\x00-\\x1F\\x7F\\s]+/g, '').toLowerCase();
            if (
              norm.indexOf('javascript:') === 0 ||
              norm.indexOf('vbscript:') === 0 ||
              norm.indexOf('file:') === 0 ||
              (norm.indexOf('data:') === 0 && (norm.indexOf('data:image/') !== 0 || norm.indexOf('data:image/svg') === 0))
            ) {
              return '#';
            }
          }
          return s;
        }

        // Resolve a '{path}' reference against the state: 'orders.data.length'
        // walks into the value, a plain key is the state entry itself.
        function __novaResolve(pathExpr) {
          var parts = String(pathExpr).split('.');
          var curr = window.__nova_state;
          for (var i = 0; i < parts.length; i++) {
            if (curr === null || curr === undefined || typeof curr !== 'object') return undefined;
            curr = curr[parts[i]];
          }
          return curr;
        }

        function __novaSubstitute(template) {
          var res = template;
          res = res.replace(/\\{([A-Za-z0-9_.]+)\\}/g, function(match, name) {
            var value = __novaResolve(name);
            return value === undefined || value === null ? match : String(value);
          });
          return res;
        }

        function __novaEscapeHtml(value) {
          return String(value)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
        }

        // ------------------------------------------------------------------
        // Runtime conditions and repeats
        // ------------------------------------------------------------------
        // The compiler keeps the branches of an 'if' and the body of a 'for'
        // as templates; the runtime instantiates them when the state changes.
        // That is what makes a loading state, an error state and a list of
        // fetched rows possible without rebuilding the page.
        function __novaScope(extra) {
          var scope = {};
          for (var k in window.__nova_state) scope[k] = window.__nova_state[k];
          if (extra) { for (var e in extra) scope[e] = extra[e]; }
          return scope;
        }

        function __novaResolveIn(scope, pathExpr) {
          var parts = String(pathExpr).split('.');
          var curr = scope;
          for (var i = 0; i < parts.length; i++) {
            if (curr === null || curr === undefined || typeof curr !== 'object') return undefined;
            curr = curr[parts[i]];
          }
          return curr;
        }

        function __novaSubstituteText(template, scope) {
          return String(template).replace(/\\{([A-Za-z0-9_.]+)\\}/g, function(match, name) {
            var value = __novaResolveIn(scope, name);
            return value === undefined || value === null ? match : String(value);
          });
        }

        function __novaSubstituteIn(template, scope) {
          return String(template).replace(/\\{([A-Za-z0-9_.]+)\\}/g, function(match, name) {
            var value = __novaResolveIn(scope, name);
            return value === undefined || value === null ? match : __novaEscapeHtml(value);
          });
        }

        function __novaValue(token, scope) {
          var t = String(token).trim();
          if (t === 'true') return true;
          if (t === 'false') return false;
          if (t === 'null') return null;
          if (t === 'undefined') return undefined;
          if ((t.charAt(0) === '"' && t.charAt(t.length - 1) === '"') || (t.charAt(0) === "'" && t.charAt(t.length - 1) === "'")) {
            return t.slice(1, -1);
          }
          if (t !== '' && !isNaN(Number(t))) return Number(t);
          return __novaResolveIn(scope, t);
        }

        function __novaEvalCondition(expr, scope) {
          var e = String(expr || '').trim();
          if (!e) return false;
          if (e.charAt(0) === '(' && e.charAt(e.length - 1) === ')') {
            return __novaEvalCondition(e.slice(1, -1), scope);
          }
          var orParts = e.split('||');
          if (orParts.length > 1) {
            for (var i = 0; i < orParts.length; i++) {
              if (__novaEvalCondition(orParts[i], scope)) return true;
            }
            return false;
          }
          var andParts = e.split('&&');
          if (andParts.length > 1) {
            for (var j = 0; j < andParts.length; j++) {
              if (!__novaEvalCondition(andParts[j], scope)) return false;
            }
            return true;
          }
          if (e.charAt(0) === '!') return !__novaEvalCondition(e.slice(1), scope);
          var cmp = e.match(/^(.+?)\\s*(===|!==|==|!=|>=|<=|>|<)\\s*(.+)$/);
          if (cmp) {
            var left = __novaValue(cmp[1], scope);
            var right = __novaValue(cmp[3], scope);
            switch (cmp[2]) {
              case '==': return left == right;
              case '===': return left === right;
              case '!=': return left != right;
              case '!==': return left !== right;
              case '>': return left > right;
              case '<': return left < right;
              case '>=': return left >= right;
              case '<=': return left <= right;
            }
          }
          return !!__novaValue(e, scope);
        }

        // ------------------------------------------------------------------
        // Tables: sort and filter the rendered rows
        // ------------------------------------------------------------------
        // The table controller is declarative: table(sort: "sort",
        // filter: "query") names the state keys, and the runtime reorders or
        // hides the rows that are already in the DOM. It does not rebuild the
        // page and it does not need a second copy of the data.
        function __novaTableCells(row) {
          var cells = row.querySelectorAll('[data-nova-cell], [data-nova-header-cell]');
          if (!cells || !cells.length) cells = row.children || [];
          return cells;
        }

        function __novaTableRows(table) {
          var all = table.querySelectorAll('tr[data-nova-row]');
          var rows = [];
          for (var i = 0; i < all.length; i++) {
            var row = all[i];
            if (row.closest && row.closest('[data-nova-table]') !== table) continue;
            if (row.querySelector('[data-nova-header-cell]')) continue;
            rows.push(row);
          }
          return rows;
        }

        function __novaTableCellText(row, index) {
          var cells = __novaTableCells(row);
          var cell = cells[index];
          return cell ? String(cell.textContent || '') : '';
        }

        function __novaTableCompare(a, b) {
          var an = Number(a);
          var bn = Number(b);
          if (a !== '' && b !== '' && !isNaN(an) && !isNaN(bn)) return an - bn;
          return String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: 'base' });
        }

        function __novaTableApply(table, scope) {
          if (!table) return;
          // A virtual table owns its own window of rows; the controller must
          // not sort or hide that window as if it were the whole collection.
          if (table.querySelector && table.querySelector('[data-nova-virtual]')) return;

          var filterKey = table.getAttribute('data-nova-table-filter');
          var sortKey = table.getAttribute('data-nova-table-sort');
          var orderKey = table.getAttribute('data-nova-table-order');
          var rawQuery = filterKey ? __novaResolveIn(scope, filterKey) : '';
          var query = rawQuery === undefined || rawQuery === null ? '' : String(rawQuery).toLowerCase();
          var rows = __novaTableRows(table);
          var i;

          for (i = 0; i < rows.length; i++) {
            var text = String(rows[i].textContent || '').toLowerCase();
            if (!query || text.indexOf(query) !== -1) {
              rows[i].removeAttribute('hidden');
              rows[i].setAttribute('data-nova-match', '');
            } else {
              rows[i].setAttribute('hidden', '');
              rows[i].removeAttribute('data-nova-match');
            }
          }

          if (sortKey) {
            var rawColumn = __novaResolveIn(scope, sortKey);
            var column = parseInt(rawColumn, 10);
            if (!isNaN(column)) {
              var direction = orderKey
                ? String(__novaResolveIn(scope, orderKey) || 'asc').toLowerCase()
                : String(table.getAttribute('data-nova-table-direction') || 'asc').toLowerCase();
              if (direction !== 'desc') direction = 'asc';

              rows.sort(function(a, b) {
                var cmp = __novaTableCompare(__novaTableCellText(a, column), __novaTableCellText(b, column));
                return direction === 'desc' ? -cmp : cmp;
              });

              if (rows.length > 0 && rows[0].parentNode) {
                var parent = rows[0].parentNode;
                for (i = 0; i < rows.length; i++) parent.appendChild(rows[i]);
              }

              var headers = table.querySelectorAll('[data-nova-header-cell]');
              for (i = 0; i < headers.length; i++) {
                var header = headers[i];
                if (header.closest && header.closest('[data-nova-table]') !== table) continue;
                var headerRow = header.parentNode;
                var index = -1;
                if (headerRow) {
                  var children = headerRow.children || [];
                  for (var c = 0; c < children.length; c++) {
                    if (children[c] === header) { index = c; break; }
                  }
                }
                if (index === column) header.setAttribute('aria-sort', direction === 'desc' ? 'descending' : 'ascending');
                else header.removeAttribute('aria-sort');
              }
            }
          }

          var pageKey = table.getAttribute('data-nova-table-page');
          if (!pageKey) return;
          var pageSizeKey = table.getAttribute('data-nova-table-page-size');
          var perPage = pageSizeKey ? parseInt(__novaResolveIn(scope, pageSizeKey), 10) : 10;
          if (isNaN(perPage) || perPage < 1) perPage = 10;
          var rawPage = parseInt(__novaResolveIn(scope, pageKey), 10);
          var page = isNaN(rawPage) ? 1 : rawPage;
          if (page < 1) page = 1;

          var matched = [];
          for (i = 0; i < rows.length; i++) {
            if (rows[i].hasAttribute('data-nova-match')) matched.push(rows[i]);
          }
          var totalPages = Math.max(1, Math.ceil(matched.length / perPage));
          if (page > totalPages) page = totalPages;
          if (String(page) !== String(__novaResolveIn(scope, pageKey)) && window.setNovaState) {
            window.setNovaState(pageKey, page, false, 'table page');
          }
          var start = (page - 1) * perPage;
          var end = start + perPage;
          for (i = 0; i < rows.length; i++) {
            var pos = matched.indexOf(rows[i]);
            if (pos >= start && pos < end) rows[i].removeAttribute('hidden');
            else if (pos >= 0) rows[i].setAttribute('hidden', '');
          }
        }

        // ------------------------------------------------------------------
        // Virtualization: a long loop keeps only a window of rows in the DOM
        // ------------------------------------------------------------------
        // A loop declared as for (row in rows, virtual: "44") renders the
        // rows around the viewport and replaces them as the container
        // scrolls. Two spacer rows preserve the scroll height, so the
        // scrollbar behaves as if the whole collection were present.
        function __novaVirtualConfig(loop) {
          var rawHeight = parseFloat(loop.getAttribute('data-nova-virtual') || '');
          if (isNaN(rawHeight) || rawHeight <= 0) return null;
          var rawOverscan = parseInt(loop.getAttribute('data-nova-virtual-overscan') || '3', 10);
          if (isNaN(rawOverscan) || rawOverscan < 0) rawOverscan = 3;
          return { itemHeight: rawHeight, overscan: rawOverscan };
        }

        function __novaVirtualCollection(loop, scope) {
          var collection = __novaResolveIn(scope, loop.getAttribute('data-nova-for') || '');
          if (typeof collection === 'number') {
            var count = collection;
            collection = [];
            for (var q = 0; q < count; q++) collection.push(q + 1);
          } else if (collection && !Array.isArray(collection) && typeof collection === 'object') {
            collection = Object.keys(collection).map(function(key) { return collection[key]; });
          }
          if (!Array.isArray(collection)) collection = [];
          return collection;
        }

        function __novaVirtualViewport(loop) {
          var node = loop.parentNode;
          while (node && node.nodeType === 1) {
            var style = window.getComputedStyle ? window.getComputedStyle(node) : null;
            var overflowY = style ? style.overflowY : '';
            if ((overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay') && node.clientHeight > 0) {
              var rect = node.getBoundingClientRect ? node.getBoundingClientRect() : { top: 0 };
              return { node: node, top: rect.top || 0, height: node.clientHeight };
            }
            node = node.parentNode;
          }
          return {
            node: null,
            top: 0,
            height: window.innerHeight || (document.documentElement && document.documentElement.clientHeight) || 600
          };
        }

        function __novaVirtualItemHtml(state, index, item) {
          var itemScope = __novaScope(state.scope);
          itemScope[state.each] = item;
          itemScope[state.each + '_index'] = index;
          itemScope['index'] = index;
          var piece = __novaSubstituteIn(state.body, itemScope);
          if (!document.createElement) return piece;
          var holder = document.createElement(state.tableRows ? 'tbody' : 'div');
          holder.innerHTML = piece;
          __novaApplyRuntimeParts(holder, itemScope);
          __novaRefreshBindings(holder, itemScope);
          var descendants = holder.querySelectorAll('*');
          var urlAttrs = ['href', 'src', 'action', 'formaction', 'poster', 'data', 'background', 'cite', 'xlink:href', 'codebase'];
          for (var d = 0; d < descendants.length; d++) {
            for (var a = 0; a < urlAttrs.length; a++) {
              var attr = urlAttrs[a];
              if (descendants[d].hasAttribute && descendants[d].hasAttribute(attr)) {
                descendants[d].setAttribute(attr, __novaSafeAttrValue(attr, descendants[d].getAttribute(attr)));
              }
            }
          }
          return holder.innerHTML;
        }

        function __novaVirtualRange(loop, state) {
          var total = state.collection.length;
          var view = __novaVirtualViewport(loop);
          var rect = loop.getBoundingClientRect ? loop.getBoundingClientRect() : { top: 0 };
          var startPx = view.node ? (view.top - (rect.top || 0)) : -(rect.top || 0);
          if (!isFinite(startPx) || startPx < 0) startPx = 0;
          var endPx = startPx + view.height;
          var start = Math.floor(startPx / state.itemHeight) - state.overscan;
          var end = Math.ceil(endPx / state.itemHeight) + state.overscan;
          if (start < 0) start = 0;
          if (end > total) end = total;
          if (end < start) end = start;
          return { start: start, end: end };
        }

        function __novaVirtualBind(loop, state) {
          if (state.bound) return;
          state.bound = true;
          state.handler = function() {
            if (state.frame) return;
            var run = function() {
              state.frame = 0;
              __novaVirtualRender(loop, state.scope, false);
            };
            if (window.requestAnimationFrame) state.frame = window.requestAnimationFrame(run);
            else state.frame = window.setTimeout ? window.setTimeout(run, 16) : 0;
          };
          var view = __novaVirtualViewport(loop);
          state.container = view.node;
          if (view.node && view.node.addEventListener) {
            view.node.addEventListener('scroll', state.handler, { passive: true });
          } else if (window.addEventListener) {
            window.addEventListener('scroll', state.handler, { passive: true });
          }
          if (window.addEventListener) window.addEventListener('resize', state.handler);
        }

        function __novaVirtualRender(loop, scope, force) {
          var config = __novaVirtualConfig(loop);
          if (!config) return false;
          var body = loop.querySelector('template[data-nova-for-body]');
          if (!body) return false;
          var tableRows = loop.hasAttribute('data-nova-for-table-body');
          var content = tableRows ? loop : loop.querySelector('[data-nova-for-content]');
          if (!content) return false;

          var state = loop.__novaVirtualState;
          if (!state) {
            state = { range: null, bound: false, frame: 0 };
            loop.__novaVirtualState = state;
          }
          state.itemHeight = config.itemHeight;
          state.overscan = config.overscan;
          state.each = loop.getAttribute('data-nova-each') || 'item';
          state.tableRows = tableRows;
          state.scope = scope;
          state.body = body.innerHTML;
          state.collection = __novaVirtualCollection(loop, scope);

          var range = __novaVirtualRange(loop, state);
          if (
            !force &&
            state.range &&
            state.range.start === range.start &&
            state.range.end === range.end &&
            state.range.total === state.collection.length
          ) {
            __novaVirtualBind(loop, state);
            return true;
          }
          state.range = { start: range.start, end: range.end, total: state.collection.length };

          var html = '';
          for (var i = range.start; i < range.end; i++) {
            html += __novaVirtualItemHtml(state, i, state.collection[i]);
          }
          var top = range.start * state.itemHeight;
          var bottom = Math.max(0, (state.collection.length - range.end) * state.itemHeight);

          if (tableRows) {
            var columns = 1;
            var table = loop.closest ? loop.closest('[data-nova-table]') : null;
            if (table) {
              var header = table.querySelector('[data-nova-header-cell]');
              var headerRow = header ? header.parentNode : null;
              if (headerRow && headerRow.children) columns = headerRow.children.length || 1;
            }
            html =
              '<tr data-nova-virtual-spacer="top" aria-hidden="true"><td colspan="' + columns + '" style="height:' + top + 'px;padding:0;border:0;"></td></tr>' +
              html +
              '<tr data-nova-virtual-spacer="bottom" aria-hidden="true"><td colspan="' + columns + '" style="height:' + bottom + 'px;padding:0;border:0;"></td></tr>' +
              '<template data-nova-for-body>' + state.body + '</template>';
          } else {
            html =
              '<div data-nova-virtual-spacer="top" aria-hidden="true" style="height:' + top + 'px"></div>' +
              html +
              '<div data-nova-virtual-spacer="bottom" aria-hidden="true" style="height:' + bottom + 'px"></div>';
          }
          content.innerHTML = html;
          __novaVirtualBind(loop, state);
          return true;
        }

        window.__nova_virtual_render = __novaVirtualRender;

        document.addEventListener('click', function(event) {
          var target = event.target;
          var cell = target && target.closest ? target.closest('[data-nova-header-cell]') : null;
          if (!cell) return;
          var table = cell.closest('[data-nova-table]');
          if (!table) return;
          var sortKey = table.getAttribute('data-nova-table-sort');
          if (!sortKey) return;

          var row = cell.parentNode;
          var children = row ? row.children || [] : [];
          var column = -1;
          for (var i = 0; i < children.length; i++) {
            if (children[i] === cell) { column = i; break; }
          }
          if (column < 0) return;

          var orderKey = table.getAttribute('data-nova-table-order');
          var current = __novaResolve(sortKey);
          var direction = orderKey
            ? String(__novaResolve(orderKey) || 'asc').toLowerCase()
            : String(table.getAttribute('data-nova-table-direction') || 'asc').toLowerCase();
          var next = String(current) === String(column) && direction === 'asc' ? 'desc' : 'asc';

          table.setAttribute('data-nova-table-direction', next);
          if (orderKey) window.setNovaState(orderKey, next, false, 'table sort');
          window.setNovaState(sortKey, column, false, 'table sort');
        });

        function __novaRefreshBindings(root, scope) {
          var els = root.querySelectorAll('[data-nova-bind]');
          for (var i = 0; i < els.length; i++) {
            var el = els[i];
            if (el.closest && el.closest('[data-nova-for]')) continue;
            var bindingAttr = el.getAttribute('data-nova-bind') || '';
            var bindings = bindingAttr.split(',');
            for (var b = 0; b < bindings.length; b++) {
              var parts = bindings[b].trim().split(':');
              var prop = parts[0];
              if (prop === 'content' || prop === 'text') {
                var tmpl = el.getAttribute('data-nova-tmpl');
                if (tmpl) el.textContent = __novaSubstituteText(tmpl, scope);
              } else {
                var attrTmpl = el.getAttribute('data-nova-tmpl-' + prop);
                if (attrTmpl) el.setAttribute(prop, __novaSafeAttrValue(prop, __novaSubstituteText(attrTmpl, scope)));
              }
            }
          }
        }

        function __novaApplyRuntimeParts(root, scope) {
          root = root || document;
          scope = scope || __novaScope();

          // The conditions: show the branch whose condition holds.
          var nodes = root.querySelectorAll('[data-nova-if]');
          for (var i = 0; i < nodes.length; i++) {
            var node = nodes[i];
            var content = node.querySelector('[data-nova-if-content]');
            if (!content) continue;
            var holds = __novaEvalCondition(node.getAttribute('data-nova-if') || '', scope);
            var branch = holds ? 'then' : 'else';
            if (content.getAttribute('data-nova-branch') === branch) continue;
            var tpl = node.querySelector('template[data-nova-branch="' + branch + '"]');
            if (!tpl) continue;
            content.innerHTML = tpl.innerHTML;
            content.setAttribute('data-nova-branch', branch);
            __novaApplyRuntimeParts(content, scope);
            __novaRefreshBindings(content, scope);
          }

          // The repeats: one copy of the body per item.
          var loops = root.querySelectorAll('[data-nova-for]');
          for (var j = 0; j < loops.length; j++) {
            var loop = loops[j];
            if (loop.hasAttribute('data-nova-virtual')) {
              __novaVirtualRender(loop, scope, true);
              continue;
            }
            var tableRows = loop.hasAttribute('data-nova-for-table-body');
            var loopContent = loop.querySelector('[data-nova-for-content]');
            if (!loopContent && tableRows) loopContent = loop;
            var body = loop.querySelector('template[data-nova-for-body]');
            if (!loopContent || !body) continue;
            var bodyTemplate = body.innerHTML;
            var each = loop.getAttribute('data-nova-each') || 'item';
            var collection = __novaResolveIn(scope, loop.getAttribute('data-nova-for') || '');
            if (typeof collection === 'number') {
              var count = collection;
              collection = [];
              for (var q = 0; q < count; q++) collection.push(q + 1);
            } else if (collection && !Array.isArray(collection) && typeof collection === 'object') {
              collection = Object.keys(collection).map(function(key) { return collection[key]; });
            }
            if (!Array.isArray(collection)) collection = [];
            var html = '';
            for (var m = 0; m < collection.length; m++) {
              var itemScope = __novaScope(scope);
              itemScope[each] = collection[m];
              itemScope[each + '_index'] = m;
              itemScope['index'] = m;
              var piece = __novaSubstituteIn(body.innerHTML, itemScope);
              if (document.createElement) {
                var holder = document.createElement(tableRows ? 'tbody' : 'div');
                holder.innerHTML = piece;
                __novaApplyRuntimeParts(holder, itemScope);
                __novaRefreshBindings(holder, itemScope);
                var descendants = holder.querySelectorAll('*');
                var urlAttrs = ['href', 'src', 'action', 'formaction', 'poster', 'data', 'background', 'cite', 'xlink:href', 'codebase'];
                for (var d = 0; d < descendants.length; d++) {
                  for (var a = 0; a < urlAttrs.length; a++) {
                    var attr = urlAttrs[a];
                    if (descendants[d].hasAttribute && descendants[d].hasAttribute(attr)) {
                      descendants[d].setAttribute(attr, __novaSafeAttrValue(attr, descendants[d].getAttribute(attr)));
                    }
                  }
                }
                piece = holder.innerHTML;
              }
              html += piece;
            }
            loopContent.innerHTML = tableRows
              ? html + '<template data-nova-for-body>' + bodyTemplate + '</template>'
              : html;
          }

          // The tables follow the state too: the rows are already in the DOM,
          // so this reorders or hides them instead of rebuilding the table.
          var tables = root.querySelectorAll('[data-nova-table]');
          for (var t = 0; t < tables.length; t++) __novaTableApply(tables[t], scope);
        }

        // The evaluator and the applier are exposed: a test can drive them,
        // and an app can use the evaluator for its own conditions.
        window.__nova_eval = __novaEvalCondition;
        window.__nova_apply_parts = __novaApplyRuntimeParts;
        window.__nova_apply_table = __novaTableApply;

        // The error boundary: an unexpected error in the runtime must not
        // take the rest of the page with it. The data sources are isolated per
        // state already; this catches everything else.
        window.addEventListener('error', function(event) {
          try {
            window.dispatchEvent(new CustomEvent('nova:runtime-error', {
              detail: { message: event && event.message ? event.message : 'unknown error' },
              bubbles: true
            }));
          } catch (e) {}
        });
        window.addEventListener('unhandledrejection', function(event) {
          try {
            var reason = event && event.reason;
            window.dispatchEvent(new CustomEvent('nova:runtime-error', {
              detail: { message: reason && reason.message ? reason.message : String(reason || 'unknown rejection') },
              bubbles: true
            }));
          } catch (e) {}
        });

        // F-65: the client telemetry ring buffer. Every runtime event lands
        // here so dev tooling can read the recent history and an embedder can
        // hook the error names through window.__novaOnError.
        try {
          (function () {
            var subs = [];
            var buf = [];
            var seq = 0;
            var api = {
              max: 40,
              startedAt: Date.now(),
              events: buf,
              onEvent: function (fn) {
                try {
                  if (typeof fn === 'function') {
                    subs.push(fn);
                    return function () {
                      var i = subs.indexOf(fn);
                      if (i >= 0) subs.splice(i, 1);
                    };
                  }
                } catch (e) {}
                return function () {};
              }
            };
            window.__novaTelemetry = api;
            var push = function (name, detail) {
              try {
                var data = detail || {};
                var json = JSON.stringify(data);
                if (json.length > 2048) {
                  data = { truncated: true, preview: json.slice(0, 2048) };
                }
                var entry = { name: name, at: Date.now(), data: data, seq: ++seq };
                buf.push(entry);
                while (buf.length > api.max) buf.shift();
                if ((name === 'nova:runtime-error' || name === 'nova:stream-error') && typeof window.__novaOnError === 'function') {
                  try { window.__novaOnError(entry); } catch (e) {}
                }
                for (var i = 0; i < subs.length; i++) {
                  try { subs[i](entry); } catch (e) {}
                }
              } catch (e) {}
            };
            var names = [
              'nova:state-changed',
              'nova:form-result',
              'nova:runtime-error',
              'nova:action',
              'nova:invalidated',
              'nova:stream-error'
            ];
            for (var n = 0; n < names.length; n++) {
              (function (name) {
                window.addEventListener(name, function (ev) { push(name, ev && ev.detail); });
              })(names[n]);
            }
          })();
        } catch (e) {}

        window.setNovaState = function(key, val, skipPost, actionName) {
          const oldVal = window.__nova_state[key];
          window.__nova_state[key] = val;
          document.querySelectorAll('[data-nova-bind]').forEach(el => {
            const bindingAttr = el.getAttribute('data-nova-bind') || '';
            const bindings = bindingAttr.split(',');
            bindings.forEach(binding => {
              const [prop, stateKey] = binding.trim().split(':');
              if (stateKey === key || stateKey.indexOf(key + '.') === 0) {
                if (prop === 'content' || prop === 'text') {
                  const tmpl = el.getAttribute('data-nova-tmpl');
                  if (tmpl) {
                    let res = tmpl;
                    for (const k in window.__nova_state) {
                      res = __novaSubstitute(res);
                    }
                    el.textContent = res;
                  } else {
                    el.textContent = String(val);
                  }
                } else {
                  const tmpl = el.getAttribute('data-nova-tmpl-' + prop);
                  if (tmpl) {
                    let res = tmpl;
                    for (const k in window.__nova_state) {
                      res = __novaSubstitute(res);
                    }
                    el.setAttribute(prop, __novaSafeAttrValue(prop, res));
                  } else {
                    el.setAttribute(prop, __novaSafeAttrValue(prop, String(val)));
                  }
                }
              }
            });
          });
          window.dispatchEvent(new CustomEvent('nova:state-changed', { detail: { key, value: val, action: actionName || 'direct' } }));
          // The conditions and the repeats follow the state.
          try { __novaApplyRuntimeParts(); } catch (e) {}
          if (!skipPost) {
            try {
              if (window.parent && window.parent !== window) {
                window.parent.postMessage({
                  type: 'nova:state_mutation',
                  key,
                  value: val,
                  oldValue: oldVal,
                  action: actionName || ('set ' + key),
                  allState: Object.assign({}, window.__nova_state),
                  timestamp: Date.now()
                }, '*');
                window.parent.postMessage({ type: 'nova:state_change', key, value: val, allState: window.__nova_state }, '*');
              }
            } catch {}
          }
        };

        window.addEventListener('message', (e) => {
          if (e.origin !== window.location.origin) return;
          // GAP-SEC-04: the preview only accepts messages from its parent.
          if (window.parent && e.source !== window.parent) return;
          if (!e.data) return;
          if (e.data.type === 'nova:set_state') {
            window.setNovaState(e.data.key, e.data.value, false, e.data.action || 'Studio Inspector');
          } else if (e.data.type === 'nova:time_travel') {
            const targetState = e.data.state || {};
            // Drop keys introduced after the snapshot so preview state matches it exactly.
            for (const k of Object.keys(window.__nova_state)) {
              if (!(k in targetState)) {
                delete window.__nova_state[k];
              }
            }
            for (const k in targetState) {
              window.setNovaState(k, targetState[k], true);
            }
          } else if (e.data.type === 'nova:get_state') {
            try {
              if (window.parent && window.parent !== window) {
                window.parent.postMessage({ type: 'nova:state_snapshot', allState: window.__nova_state }, '*');
              }
            } catch {}
          }
        });

        // Theme mode: light, dark, or system. The palette lives in CSS, so a
        // switch is an attribute change and never a rebuild.
        function __novaSetTheme(mode) {
          if (mode !== 'light' && mode !== 'dark' && mode !== 'system') return false;
          document.documentElement.setAttribute('data-nova-theme', mode);
          try { localStorage.setItem('nova:theme', mode); } catch (e) {}
          window.dispatchEvent(new CustomEvent('nova:theme-changed', {
            detail: { theme: mode },
            bubbles: true
          }));
          return true;
        }
        function __novaToggleTheme() {
          var current = document.documentElement.getAttribute('data-nova-theme') || 'dark';
          if (current === 'system') {
            var prefersDark = true;
            try {
              prefersDark = !window.matchMedia || window.matchMedia('(prefers-color-scheme: dark)').matches;
            } catch (e) {}
            current = prefersDark ? 'dark' : 'light';
          }
          return __novaSetTheme(current === 'dark' ? 'light' : 'dark');
        }
        window.setNovaTheme = __novaSetTheme;
        window.toggleNovaTheme = __novaToggleTheme;

        function evaluateAction(actionStr) {
          const trimmed = actionStr.trim();
          const opMatch = trimmed.match(/^([a-zA-Z0-9_]+)\\s*(\\+=|-=|\\*=|\\/=)\\s*(-?[0-9.]+)$/);
          if (opMatch) {
            const key = opMatch[1];
            const op = opMatch[2];
            const num = parseFloat(opMatch[3]);
            const curr = typeof window.__nova_state[key] === 'number' ? window.__nova_state[key] : 0;
            let nextVal = curr;
            if (op === '+=') nextVal += num;
            else if (op === '-=') nextVal -= num;
            else if (op === '*=') nextVal *= num;
            else if (op === '/=') nextVal = num !== 0 ? nextVal / num : nextVal;
            window.setNovaState(key, nextVal, false, actionStr);
            return true;
          }
          const incMatch = trimmed.match(/^([a-zA-Z0-9_]+)(\\+\\+|--)$/);
          if (incMatch) {
            const key = incMatch[1];
            const curr = typeof window.__nova_state[key] === 'number' ? window.__nova_state[key] : 0;
            window.setNovaState(key, incMatch[2] === '++' ? curr + 1 : curr - 1, false, actionStr);
            return true;
          }
          const toggleMatch = trimmed.match(/^([a-zA-Z0-9_]+)\\s*=\\s*!\\s*([a-zA-Z0-9_]+)$/);
          if (toggleMatch && toggleMatch[1] === toggleMatch[2]) {
            const key = toggleMatch[1];
            window.setNovaState(key, !window.__nova_state[key], false, actionStr);
            return true;
          }
          const assignMatch = trimmed.match(/^([a-zA-Z0-9_]+)\\s*=\\s*([a-zA-Z0-9_."'-]+)$/);
          if (assignMatch) {
            const key = assignMatch[1];
            let rawVal = assignMatch[2];
            let nextVal = rawVal;
            if (rawVal === 'true') nextVal = true;
            else if (rawVal === 'false') nextVal = false;
            else if (!isNaN(Number(rawVal))) nextVal = Number(rawVal);
            else if ((rawVal.startsWith('"') && rawVal.endsWith('"')) || (rawVal.startsWith("'") && rawVal.endsWith("'"))) {
              nextVal = rawVal.slice(1, -1);
            }
            window.setNovaState(key, nextVal, false, actionStr);
            return true;
          }

          // Optimistic update: optimistic(done, true, "/api/todos/1")
          const optimisticMatch = trimmed.match(/^optimistic\\(\\s*([A-Za-z_][A-Za-z0-9_]*)\\s*,\\s*(.+?)\\s*,\\s*["']([^"']+)["']\\s*\\)$/);
          if (optimisticMatch) {
            const key = optimisticMatch[1];
            const rawValue = optimisticMatch[2].trim();
            const url = optimisticMatch[3].trim();
            let value;
            let resolved = true;
            if ((rawValue.startsWith('"') && rawValue.endsWith('"')) || (rawValue.startsWith("'") && rawValue.endsWith("'"))) {
              value = rawValue.slice(1, -1);
            } else if (rawValue === 'true') {
              value = true;
            } else if (rawValue === 'false') {
              value = false;
            } else if (rawValue === 'null') {
              value = null;
            } else if (!isNaN(Number(rawValue)) && rawValue !== '') {
              value = Number(rawValue);
            } else if (/^[A-Za-z_][A-Za-z0-9_]*(\\.[A-Za-z_][A-Za-z0-9_]*)*$/.test(rawValue)) {
              const parts = rawValue.split('.');
              value = window.__nova_state[parts[0]];
              for (let i = 1; i < parts.length && value !== undefined && value !== null; i++) {
                value = value[parts[i]];
              }
              resolved = value !== undefined;
            } else {
              resolved = false;
            }
            if (resolved) return __novaOptimistic(key, value, url);
          }

          // Pagination: loadMore(rows) or loadMore(rows, "/api/rows?cursor={cursor}")
          const loadMoreMatch = trimmed.match(/^loadMore\\(\\s*([A-Za-z_][A-Za-z0-9_]*)\\s*(?:,\\s*["']([^"']+)["']\\s*)?\\)$/);
          if (loadMoreMatch) {
            return __novaLoadMore(loadMoreMatch[1], loadMoreMatch[2] || '');
          }

          // Theme: setTheme('light' | 'dark' | 'system') or toggleTheme()
          const setThemeMatch = trimmed.match(/^setTheme\\(\\s*["'](light|dark|system)["']\\s*\\)$/);
          if (setThemeMatch) return window.setNovaTheme(setThemeMatch[1]);
          if (/^toggleTheme\\(\\s*\\)$/.test(trimmed)) return window.toggleNovaTheme();

          // Scene timelines (F-55 v3): playTimeline('name'), pauseTimeline,
          // stopTimeline - the scene viewer island listens for the event.
          const timelineMatch = trimmed.match(/^(playTimeline|pauseTimeline|stopTimeline)\\(\\s*["']([^"']+)["']\\s*\\)$/);
          if (timelineMatch) {
            window.dispatchEvent(new CustomEvent('nova:scene-timeline', { detail: { name: timelineMatch[2], cmd: timelineMatch[1].replace('Timeline', '').toLowerCase() } }));
            return true;
          }
          // Navigation: navigate('/route') or navigate("path")
          const navMatch = trimmed.match(/^navigate\\(\\s*["']([^"']+)["']\\s*\\)$/);
          if (navMatch) {
            const target = navMatch[1].trim();
            // Restrict navigation to relative paths or safe local origins
            if (target && !/^(javascript|data|vbscript):/i.test(target)) {
              try {
                window.location.href = target;
                return true;
              } catch (e) {
                console.error('[Nova Action] Navigation error:', e);
              }
            }
            return false;
          }

          // External URL opener: openUrl('https://...')
          const openMatch = trimmed.match(/^openUrl\\(\\s*["']([^"']+)["']\\s*\\)$/);
          if (openMatch) {
            const url = openMatch[1].trim();
            if (/^https?:\\/\\//i.test(url) || url.startsWith('/')) {
              try {
                window.open(url, '_blank', 'noopener,noreferrer');
                return true;
              } catch (e) {
                console.error('[Nova Action] openUrl error:', e);
              }
            }
            return false;
          }

          return false;
        }

        // Two-way form binding (GAP: forms/data integration).
        function __novaControlValue(el) {
          var type = (el.type || '').toString().toLowerCase();
          if (type === 'checkbox') return !!el.checked;
          if (type === 'number' || type === 'range') return el.value === '' ? '' : Number(el.value);
          return el.value;
        }
        function __novaSyncModel(el) {
          var key = el.getAttribute('data-nova-model');
          if (!key) return;
          var val = window.__nova_state[key];
          var type = (el.type || '').toString().toLowerCase();
          if (type === 'checkbox' || type === 'radio') {
            el.checked = !!val;
          } else {
            el.value = (val === undefined || val === null) ? '' : String(val);
          }
        }
        function __novaInitModels() {
          var els = document.querySelectorAll('[data-nova-model]');
          for (var i = 0; i < els.length; i++) {
            (function (el) {
              var key = el.getAttribute('data-nova-model');
              if (!key) return;
              // Only seed from state when the key exists; otherwise keep the authored value.
              if (Object.prototype.hasOwnProperty.call(window.__nova_state, key)) {
                __novaSyncModel(el);
              }
              var type = (el.type || '').toString().toLowerCase();
              var evt = (el.tagName === 'SELECT' || type === 'checkbox' || type === 'radio') ? 'change' : 'input';
              el.addEventListener(evt, function () {
                window.setNovaState(key, __novaControlValue(el), false, 'input ' + key);
              });
            })(els[i]);
          }
        }
        if (document.readyState === 'loading') {
          document.addEventListener('DOMContentLoaded', __novaInitModels);
        } else {
          try { __novaInitModels(); } catch (e) {}
        }
        document.addEventListener('input', __novaValidateEvent);
        document.addEventListener('change', __novaValidateEvent);
        // The data sources are fetched last: the runtime has to exist before
        // the first one publishes its state.
        (function() {
          var loads = Object.assign({}, ${safeJsonForScript(initialStoreLoads(options.stores))}, ${safeJsonForScript(options.loads || {})});
          for (var key in loads) {
            window.__nova_state[key] = window.__nova_load(loads[key], key);
          }
        })();
        // The conditions and the repeats are applied once the page is there.
        if (document.readyState === 'loading') {
          document.addEventListener('DOMContentLoaded', function () {
            try { __novaApplyRuntimeParts(); } catch (e) {}
            try { __novaConnectStreams(); } catch (e) {}
          });
        } else {
          try { __novaApplyRuntimeParts(); } catch (e) {}
          try { __novaConnectStreams(); } catch (e) {}
        }
        window.addEventListener('nova:state-changed', function (e) {
          var detail = e && e.detail ? e.detail : {};
          if (typeof detail.action === 'string' && detail.action.indexOf('input ') === 0) return;
          var key = detail.key;
          if (!key) return;
          var els = document.querySelectorAll('[data-nova-model]');
          for (var i = 0; i < els.length; i++) {
            if (els[i].getAttribute('data-nova-model') === key) __novaSyncModel(els[i]);
          }
        });

        window.__nova_eval_action = evaluateAction;
        window.__nova_validate_form = __novaValidateForm;
        window.__nova_clone = __novaClone;
        window.__nova_queue_write = __novaQueueWrite;
        window.__nova_is_offline = __novaIsOffline;
      })();
    </script>`
      : "";

    const actionDispatcherScript = `
    <script id="__nova_actions">
      // Nova Declarative Action Dispatcher (Safe event model without inline scripts)
      document.addEventListener('click', (event) => {
        const target = event.target ? event.target.closest('[data-nova-action]') : null;
        if (target) {
          const actionId = target.getAttribute('data-nova-action');
          if (actionId) {
            if (window.__nova_eval_action) {
              window.__nova_eval_action(actionId);
            }
            window.dispatchEvent(new CustomEvent('nova:action', {
              detail: { action: actionId, elementId: target.id || null, originalEvent: event },
              bubbles: true
            }));
          }
        }
      });

      // Declarative form submission: onSubmit -> data-nova-submit
      document.addEventListener('submit', (event) => {
        const form = event.target ? event.target.closest('[data-nova-submit]') : null;
        const apiForm = event.target ? event.target.closest('form[action]') : null;
        if (!form && !apiForm) return;
        event.preventDefault();

        const target = form || apiForm;
        const validation = window.__nova_validate_form
          ? window.__nova_validate_form(target)
          : { valid: true, errors: {}, invalid: [], firstInvalid: null };
        if (!validation.valid) {
          if (typeof target.reportValidity === 'function') {
            try { target.reportValidity(); } catch (e) {}
          }
          if (validation.firstInvalid && typeof validation.firstInvalid.focus === 'function') {
            try { validation.firstInvalid.focus(); } catch (e) {}
          }
          window.dispatchEvent(new CustomEvent('nova:form-invalid', {
            detail: {
              errors: validation.errors,
              fields: validation.invalid,
              elementId: target.id || null,
              originalEvent: event,
              form: target
            },
            bubbles: true
          }));
          return;
        }
        window.dispatchEvent(new CustomEvent('nova:form-valid', {
          detail: { elementId: target.id || null, originalEvent: event, form: target },
          bubbles: true
        }));

        if (form) {
          const actionId = form.getAttribute('data-nova-submit');
          if (actionId && window.__nova_eval_action) {
            window.__nova_eval_action(actionId);
          }
          window.dispatchEvent(new CustomEvent('nova:action', {
            detail: { action: actionId, elementId: form.id || null, originalEvent: event, form: form },
            bubbles: true
          }));
        }

        // A form with an action posts its fields as JSON to that URL, and the
        // response lands in the state named by the 'result' attribute.
        const url = target && target.getAttribute('action') ? target.getAttribute('action') : '';
        if (!url) return;
        const isRemote = url.indexOf('http://') === 0 || url.indexOf('https://') === 0 || url.charAt(0) === '/';
        if (!isRemote) return;

        const resultKey = target.getAttribute('result') || '';
        const optimisticKey = target.getAttribute('data-nova-optimistic') || '';
        const method = (target.getAttribute('method') || 'post').toLowerCase() === 'get' ? 'GET' : 'POST';
        const payload = {};
        const fields = target.querySelectorAll('input, textarea, select');
        for (let i = 0; i < fields.length; i++) {
          const field = fields[i];
          const name = field.getAttribute('name');
          if (!name) continue;
          payload[name] = field.type === 'checkbox' ? field.checked : field.value;
        }

        // The write lands in state before the request leaves. A list state
        // gets the new record appended; every other state gets the payload.
        let previousOptimistic;
        let optimisticValue;
        if (optimisticKey) {
          const clone = window.__nova_clone || function(value) {
            try { return JSON.parse(JSON.stringify(value)); } catch (e) { return value; }
          };
          previousOptimistic = clone(window.__nova_state[optimisticKey]);
          optimisticValue = Array.isArray(previousOptimistic)
            ? previousOptimistic.concat([payload])
            : payload;
          window.setNovaState(optimisticKey, optimisticValue, false, 'form optimistic ' + url);
        }
        const rollback = function(err) {
          if (!optimisticKey) return;
          window.setNovaState(optimisticKey, previousOptimistic, false, 'form rollback ' + url);
          window.dispatchEvent(new CustomEvent('nova:optimistic-rollback', {
            detail: {
              key: optimisticKey,
              value: previousOptimistic,
              optimistic: optimisticValue,
              url: url,
              error: err && err.message ? err.message : String(err),
              form: target
            },
            bubbles: true
          }));
        };

        const formBody = method === 'GET' ? undefined : JSON.stringify(payload);
        if (method !== 'GET' && window.__nova_queue_write && window.__nova_is_offline && window.__nova_is_offline()) {
          // The browser is offline: the write waits in the queue.
          window.__nova_queue_write(url, formBody, method);
          window.dispatchEvent(new CustomEvent('nova:form-result', {
            detail: { ok: false, queued: true, url: url, result: resultKey, optimistic: optimisticKey || null },
            bubbles: true
          }));
          return;
        }
        fetch(url, {
          method: method,
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          credentials: 'same-origin',
          body: formBody
        })
          .then(function(res) {
            // A rejected fetch is the network; a rejected json() is a bad body.
            return res.json().then(
              function(data) { return { ok: res.ok, status: res.status, data: data }; },
              function(err) { err.network = false; throw err; }
            );
          }, function(err) { err.network = true; throw err; })
          .then(function(res) {
            // F-33: an expired session is a distinct refusal — the auth
            // runtime turns it into an event and possibly a login redirect.
            if (window.__novaHandleAuth) window.__novaHandleAuth(res.status, url);
            const refused = !res.ok || (res.data && typeof res.data === 'object' && res.data.ok === false);
            if (refused) {
              rollback(new Error((res.data && res.data.error) || ('The form request to ' + url + ' was refused.')));
              if (resultKey && resultKey !== optimisticKey) {
                window.setNovaState(resultKey, res.data, false, 'form ' + url);
              }
              window.dispatchEvent(new CustomEvent('nova:form-result', {
                detail: { ok: false, data: res.data, url: url, result: resultKey, optimistic: optimisticKey || null },
                bubbles: true
              }));
              return;
            }
            if (resultKey) window.setNovaState(resultKey, res.data, false, 'form ' + url);
            if (optimisticKey) {
              window.dispatchEvent(new CustomEvent('nova:optimistic-commit', {
                detail: { key: optimisticKey, value: optimisticValue, previous: previousOptimistic, url: url, data: res.data, form: target },
                bubbles: true
              }));
            }
            window.dispatchEvent(new CustomEvent('nova:form-result', {
              detail: { ok: true, data: res.data, url: url, result: resultKey, optimistic: optimisticKey || null },
              bubbles: true
            }));
          })
          .catch(function(err) {
            // The network is down: the write is queued, not lost.
            if (err && err.network === true && window.__nova_queue_write && method !== 'GET') {
              window.__nova_queue_write(url, formBody, method);
              window.dispatchEvent(new CustomEvent('nova:form-result', {
                detail: { ok: false, queued: true, url: url, result: resultKey, optimistic: optimisticKey || null },
                bubbles: true
              }));
              return;
            }
            rollback(err);
            if (resultKey && resultKey !== optimisticKey) {
              window.setNovaState(resultKey, { error: err && err.message ? err.message : String(err) }, false, 'form ' + url);
            }
            window.dispatchEvent(new CustomEvent('nova:form-result', {
              detail: {
                ok: false,
                error: err && err.message ? err.message : String(err),
                url: url,
                result: resultKey,
                optimistic: optimisticKey || null
              },
              bubbles: true
            }));
          });
      });
    </script>`;

    const tokens = options.themeTokens || {};
    const themePreset = resolveNovaThemePreset(options.themePreset);
    const themeMode: NovaThemeMode =
      options.theme === "light" || options.theme === "system" ? options.theme : "dark";
    const isLightTheme = themeMode === "light";

    const defaultPalette = (mode: "light" | "dark"): NovaThemePalette =>
      mode === "light"
        ? {
            primaryColor: "#0284c7",
            secondaryColor: "#6366f1",
            accentColor: "#f59e0b",
            backgroundColor: "#f8fafc",
            surfaceColor: "#ffffff",
            textColor: "#0f172a",
            borderColor: "#e2e8f0",
            mutedColor: "#64748b",
            onPrimaryColor: "#ffffff",
          }
        : {
            primaryColor: "#38bdf8",
            secondaryColor: "#818cf8",
            accentColor: "#ec4899",
            backgroundColor: "#0f172a",
            surfaceColor: "#1e293b",
            textColor: "#f8fafc",
            borderColor: "#334155",
            mutedColor: "#94a3b8",
            onPrimaryColor: "#0f172a",
          };

    const resolvePalette = (mode: "light" | "dark"): NovaThemePalette => {
      const base = themePreset ? themePreset[mode] : defaultPalette(mode);
      return {
        primaryColor: sanitizeThemeValue(tokens.primaryColor, base.primaryColor),
        secondaryColor: sanitizeThemeValue(tokens.secondaryColor, base.secondaryColor),
        accentColor: sanitizeThemeValue(tokens.accentColor, base.accentColor),
        backgroundColor: sanitizeThemeValue(tokens.backgroundColor, base.backgroundColor),
        surfaceColor: sanitizeThemeValue(tokens.surfaceColor, base.surfaceColor),
        textColor: sanitizeThemeValue(tokens.textColor, base.textColor),
        borderColor: sanitizeThemeValue(tokens.borderColor, base.borderColor),
        mutedColor: sanitizeThemeValue(tokens.mutedColor, base.mutedColor),
        onPrimaryColor: sanitizeThemeValue(tokens.onPrimaryColor, base.onPrimaryColor),
      };
    };

    const lightPalette = resolvePalette("light");
    const darkPalette = resolvePalette("dark");
    const effectivePalette = isLightTheme ? lightPalette : darkPalette;
    const paletteDeclarations = (palette: NovaThemePalette): string =>
      `      --nova-primary: ${palette.primaryColor};
      --nova-secondary: ${palette.secondaryColor};
      --nova-accent: ${palette.accentColor};
      --nova-bg: ${palette.backgroundColor};
      --nova-surface: ${palette.surfaceColor};
      --nova-text: ${palette.textColor};
      --nova-border: ${palette.borderColor};
      --nova-muted: ${palette.mutedColor};
      --nova-on-primary: ${palette.onPrimaryColor};
`;

    const bgBody = effectivePalette.backgroundColor;
    const textBody = effectivePalette.textColor;
    const bgContainer = effectivePalette.surfaceColor;
    const borderContainer = `border: 1px solid ${effectivePalette.borderColor};`;
    const primaryColor = effectivePalette.primaryColor;
    const secondaryColor = effectivePalette.secondaryColor;
    const accentColor = effectivePalette.accentColor;
    const borderRadius = sanitizeThemeValue(tokens.borderRadius, "12px");
    const btnText = effectivePalette.onPrimaryColor;

    // The gradient. The compiler builds the CSS from the parts, so a colour
    // stop can never break out of the declaration - and a designer can pick
    // as many stops as they like.
    const gradientToken = tokens.gradient;
    let gradientValue = "";
    let gradientCss = "";
    if (gradientToken && Array.isArray(gradientToken.colors)) {
      const stops = gradientToken.colors
        .map((color: unknown) => sanitizeThemeValue(color, ""))
        .filter((color: string) => color.length > 0);
      if (stops.length >= 2) {
        const kind = gradientToken.type === "radial" ? "radial" : "linear";
        const rawAngle = Number(gradientToken.angle);
        const angle = Number.isFinite(rawAngle) ? Math.max(0, Math.min(360, rawAngle)) : 90;
        gradientValue =
          kind === "radial"
            ? `radial-gradient(circle at 50% 0%, ${stops.join(", ")})`
            : `linear-gradient(${angle}deg, ${stops.join(", ")})`;
        gradientCss = `    .nova-gradient { background-image: ${gradientValue}; }\n`;
      }
    }

    // The self-hosted fonts. An @font-face per file, and the page's stack.
    // A font is served from the project's own assets, never from a remote
    // host, and the family and the path are both restricted to safe
    // characters, so neither can break out of the CSS.
    const fontFaces = Array.isArray(options.fonts) ? options.fonts : [];
    let fontFaceCss = "";
    const fontFamilies: string[] = [];
    for (const font of fontFaces) {
      if (!font || typeof font.family !== "string" || typeof font.source !== "string") continue;
      const family = font.family.trim();
      const source = font.source.trim().replace(/^\/+/, "");
      if (!family || !source) continue;
      if (!/^[A-Za-z0-9 _-]+$/.test(family)) continue;
      if (!/^[A-Za-z0-9._\/-]+$/.test(source)) continue;
      const display =
        font.display && ["auto", "block", "swap", "fallback", "optional"].includes(font.display)
          ? font.display
          : "swap";
      const weights =
        Array.isArray(font.weights) && font.weights.length > 0
          ? font.weights.filter((value: unknown) => typeof value === "number" && value >= 1 && value <= 1000)
          : [];
      const weightDecl = weights.length > 0 ? ` font-weight: ${weights.join(", ")};` : "";
      const styleDecl = font.style === "italic" ? " font-style: italic;" : "";
      const lower = source.toLowerCase();
      const format = lower.endsWith(".woff2") ? "woff2" : lower.endsWith(".woff") ? "woff" : "truetype";
      fontFaceCss +=
        `    @font-face { font-family: "${family}"; src: url("/${source}") format("${format}");` +
        `${weightDecl}${styleDecl} font-display: ${display}; }\n`;
      // The metrics-based fallback (no layout shift when the real font
      // swaps in): a local system font tuned to the real font's metrics.
      const metrics = font.metrics;
      const fallbackBlock = metricFallbackCss(family, (font as any).category, metrics);
      if (fallbackBlock) fontFaceCss += `    ${fallbackBlock}\n`;
      fontFamilies.push(`"${family}"`);
      if (fallbackBlock) fontFamilies.push(`"${family} Nova Fallback"`);
    }
    const fallbackStack = '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif';
    const fontStack = fontFamilies.length > 0 ? fontFamilies.join(", ") + ", " + fallbackStack : fallbackStack;

    // Animated Liquid / Fluid Background CSS Rules
    let animationCss = "";
    const animConfig = tokens.animation;
    if (animConfig && animConfig.enabled) {
      const animType = animConfig.type || "liquid-mesh";
      const speed = animConfig.speed && animConfig.speed > 0 ? animConfig.speed : 12;
      const fluidity = animConfig.fluidity && animConfig.fluidity > 0 ? animConfig.fluidity : 40;

      if (animType === "liquid-mesh") {
        animationCss = `
    /* Nova Fluid Mesh Liquid Animation */
    body {
      background: radial-gradient(circle at 20% 30%, ${primaryColor} 0%, transparent ${fluidity}%),
                  radial-gradient(circle at 80% 20%, ${secondaryColor} 0%, transparent ${fluidity}%),
                  radial-gradient(circle at 70% 80%, ${accentColor} 0%, transparent ${fluidity}%),
                  radial-gradient(circle at 20% 80%, ${secondaryColor} 0%, transparent ${fluidity}%),
                  ${bgBody} !important;
      background-size: 200% 200% !important;
      animation: novaLiquidMesh ${speed}s ease-in-out infinite alternate !important;
    }
    @keyframes novaLiquidMesh {
      0% { background-position: 0% 0%, 100% 0%, 100% 100%, 0% 100%; }
      50% { background-position: 50% 80%, 20% 60%, 80% 20%, 60% 90%; }
      100% { background-position: 100% 100%, 0% 100%, 0% 0%, 100% 0%; }
    }
        `;
      } else if (animType === "aurora-flow") {
        animationCss = `
    /* Nova Aurora Wave Flow Animation */
    body {
      background: linear-gradient(135deg, ${bgBody} 0%, ${primaryColor}44 40%, ${secondaryColor}44 70%, ${bgBody} 100%) !important;
      background-size: 300% 300% !important;
      animation: novaAuroraFlow ${speed}s cubic-bezier(0.4, 0, 0.2, 1) infinite alternate !important;
    }
    @keyframes novaAuroraFlow {
      0% { background-position: 0% 50%; }
      50% { background-position: 100% 50%; }
      100% { background-position: 0% 50%; }
    }
        `;
      } else if (animType === "gradient-shift") {
        animationCss = `
    /* Nova Gradient Linear Shift Animation */
    body {
      background: linear-gradient(45deg, ${primaryColor}, ${secondaryColor}, ${accentColor}, ${bgBody}) !important;
      background-size: 400% 400% !important;
      animation: novaGradientShift ${speed}s ease infinite !important;
    }
    @keyframes novaGradientShift {
      0% { background-position: 0% 50%; }
      50% { background-position: 100% 50%; }
      100% { background-position: 0% 50%; }
    }
        `;
      } else if (animType === "pulse-glow") {
        animationCss = `
    /* Nova Ambient Pulse Glow Animation */
    body {
      background: ${bgBody} !important;
      position: relative;
    }
    body::before {
      content: "";
      position: fixed;
      top: -20%;
      left: -20%;
      width: 140%;
      height: 140%;
      background: radial-gradient(circle, ${primaryColor}33 0%, ${secondaryColor}22 50%, transparent 70%);
      animation: novaPulseGlow ${speed}s ease-in-out infinite alternate;
      pointer-events: none;
      z-index: -1;
    }
    @keyframes novaPulseGlow {
      0% { transform: scale(0.9) rotate(0deg); opacity: 0.6; }
      100% { transform: scale(1.15) rotate(15deg); opacity: 1; }
    }
        `;
      }
    }

    const safeCustomCss = options.customCss ? options.customCss.replace(/<\/style/gi, "").replace(/</g, "") : "";
    const customCssBlock = options.customCss ? `\n    /* User Custom CSS */\n    ${safeCustomCss}\n` : "";
    const responsiveCss = this.buildResponsiveCss();
    const responsiveCssBlock = responsiveCss ? `\n    /* Nova Responsive Breakpoint Styles */\n    ${responsiveCss}\n` : "";
    const motionCss = compileMotionToCss(options.motion);
    const motionCssBlock = motionCss ? `\n    /* Nova Motion Engine */\n    ${motionCss}\n` : "";
    const motionRuntime = compileMotionRuntime(options.motion);
    const motionRuntimeScript = motionRuntime
      ? `\n  <script id="__nova_motion_runtime">\n${motionRuntime}\n  </script>`
      : "";

    return `<!DOCTYPE html>
<html lang="en" data-nova-theme="${themeMode}">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta name="color-scheme" content="dark light">
  <title>${title}</title>
  <script id="__nova_theme_boot">
try {
  var savedTheme = localStorage.getItem('nova:theme');
  if (savedTheme === 'light' || savedTheme === 'dark' || savedTheme === 'system') {
    document.documentElement.setAttribute('data-nova-theme', savedTheme);
  }
} catch (e) {}
  </script>
  <style>
    ${fontFaceCss}${gradientCss}    :root {
${paletteDeclarations(effectivePalette)}      --nova-radius: ${borderRadius};
      --nova-font: ${fontStack};
      --nova-gradient: ${gradientValue || "none"};
    }

    :root[data-nova-theme="light"] {
${paletteDeclarations(lightPalette)}    }

    :root[data-nova-theme="dark"] {
${paletteDeclarations(darkPalette)}    }

    :root[data-nova-theme="system"] {
${paletteDeclarations(lightPalette)}    }

    @media (prefers-color-scheme: dark) {
      :root[data-nova-theme="system"] {
${paletteDeclarations(darkPalette)}      }
    }

    /* Default Nova Engine Canvas CSS */
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { font-family: var(--nova-font, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif); background: ${bgBody}; color: ${textBody}; padding: 2rem; min-height: 100vh; background: var(--nova-bg); color: var(--nova-text); }
    .app-container { max-width: 800px; margin: 0 auto; background: ${bgContainer}; ${borderContainer} border-radius: var(--nova-radius); padding: 2rem; box-shadow: 0 4px 6px -1px rgb(0 0 0 / 0.1); backdrop-filter: blur(12px); background: var(--nova-surface); border-color: var(--nova-border); }
    .hero-title { font-size: 2rem; font-weight: bold; margin-bottom: 1rem; color: ${primaryColor}; color: var(--nova-primary); }
    .primary-btn { background: ${primaryColor}; color: ${btnText}; border: none; padding: 0.75rem 1.5rem; border-radius: var(--nova-radius); font-weight: 600; cursor: pointer; transition: background 0.2s, transform 0.15s; background: var(--nova-primary); color: var(--nova-on-primary); }
    .primary-btn:hover { opacity: 0.9; transform: translateY(-1px); }

    /* Low-GPU Optimization Rules */
    body.nova-paused *, body.nova-paused *::before, body.nova-paused *::after {
      animation-play-state: paused !important;
      transition: none !important;
    }
${animationCss}
${customCssBlock}${responsiveCssBlock}${motionCssBlock}
    /* The Nova component kit */
    .nova-card { background: var(--nova-surface, #ffffff); border: 1px solid var(--nova-border, #e2e8f0); border-radius: calc(var(--nova-radius) * 1.5); padding: 1.25rem; box-shadow: 0 1px 2px rgb(0 0 0 / 0.05); }
    .nova-card-header { margin-bottom: .75rem; }
    .nova-card-title { font-size: 1.05rem; font-weight: 650; color: var(--nova-text); }
    .nova-card-subtitle { font-size: .875rem; color: var(--nova-muted, #64748b); margin-top: .2rem; }
    .nova-card-body { font-size: .95rem; line-height: 1.55; }
    .nova-card-footer { margin-top: 1rem; padding-top: .75rem; border-top: 1px solid var(--nova-border, #e2e8f0); font-size: .875rem; }
    .nova-field { display: flex; flex-direction: column; gap: .35rem; margin-bottom: 1rem; }
    .nova-field-label { font-size: .8rem; font-weight: 600; color: var(--nova-text); }
    .nova-field-control input, .nova-field-control select, .nova-field-control textarea { width: 100%; padding: .5rem .65rem; border: 1px solid var(--nova-border, #cbd5e1); border-radius: var(--nova-radius); background: var(--nova-surface, #ffffff); color: var(--nova-text); font: inherit; }
    .nova-field-control input:focus, .nova-field-control select:focus, .nova-field-control textarea:focus { outline: 2px solid var(--nova-primary); outline-offset: 1px; }
    .nova-field-help { font-size: .78rem; color: var(--nova-muted, #64748b); }
    .nova-field-error { font-size: .78rem; color: #dc2626; }
    [data-nova-invalid="true"] { border-color: #dc2626 !important; }
    .nova-stat { display: flex; flex-direction: column; gap: .25rem; padding: 1rem 1.15rem; border: 1px solid var(--nova-border, #e2e8f0); border-radius: calc(var(--nova-radius) * 1.25); background: var(--nova-surface, #ffffff); }
    .nova-stat-label { font-size: .72rem; text-transform: uppercase; letter-spacing: .05em; color: var(--nova-muted, #64748b); }
    .nova-stat-value { font-size: 1.6rem; font-weight: 700; line-height: 1.1; color: var(--nova-text); }
    .nova-stat-delta { font-size: .8rem; font-weight: 600; color: var(--nova-muted, #64748b); }
    .nova-stat-delta--up { color: #16a34a; }
    .nova-stat-delta--down { color: #dc2626; }
    .nova-dialog { position: fixed; inset: 0; z-index: 1000; display: flex; align-items: center; justify-content: center; }
    .nova-dialog[hidden] { display: none; }
    .nova-dialog-backdrop { position: absolute; inset: 0; background: rgba(2, 6, 23, 0.6); }
    .nova-dialog-panel { position: relative; z-index: 1; width: min(560px, 92vw); max-height: 86vh; overflow: auto; background: var(--nova-surface, #ffffff); color: var(--nova-text); border-radius: calc(var(--nova-radius) * 1.5); box-shadow: 0 24px 64px rgba(0, 0, 0, 0.45); }
    .nova-dialog-header { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 1rem 1.25rem; border-bottom: 1px solid var(--nova-border, #e2e8f0); }
    .nova-dialog-title { font-size: 1.05rem; font-weight: 650; }
    .nova-dialog-close { background: transparent; border: none; color: var(--nova-muted, #64748b); font-size: 1.35rem; line-height: 1; cursor: pointer; padding: 0 4px; }
    .nova-dialog-close:hover { color: var(--nova-text); }
    .nova-dialog-body { padding: 1.25rem; font-size: 0.95rem; line-height: 1.55; }
    .nova-icon { display: inline-block; vertical-align: middle; flex: none; }
    .nova-icon--unknown { color: #dc2626; }
    .nova-badge { display: inline-flex; align-items: center; gap: .3rem; padding: .15rem .5rem; border-radius: 999px; font-size: .75rem; font-weight: 600; background: #e2e8f0; color: #334155; }
    .nova-badge--success { background: #dcfce7; color: #166534; }
    .nova-badge--warning { background: #fef3c7; color: #92400e; }
    .nova-badge--danger { background: #fee2e2; color: #991b1b; }
    .nova-badge--info { background: #dbeafe; color: #1e40af; }
    .nova-widget { min-height: 1.5rem; }
  </style>
${scriptsHeadHtml}</head>
<body>
  ${bodyHtml}
${scriptsBodyHtml}  ${reactivityScript}
  ${actionDispatcherScript}
  ${islandsRuntimeScript}
  ${studioBridgeScript}
  ${motionRuntimeScript}
  ${mediaRuntimeScript}
  ${dialogRuntime}
  ${liveReloadScript}
  ${FLAG_RUNTIME_SCRIPT}
  ${ANALYTICS_RUNTIME_SCRIPT}
  ${REPLAY_BOOT_SCRIPT}
  ${REPLAY_RUNTIME_SCRIPT}
  ${AUTH_RUNTIME_SCRIPT}
</body>
</html>`;
  }

  async renderNodeAsync(
    node: ElementNode,
    componentResolver: ComponentResolver | undefined,
    expansionDepth: number,
    cancellationToken: CancellationToken | undefined,
    state: { visited: number },
    enableStudioBridge = false,
    componentState?: Record<string, string | number | boolean>,
    componentProps?: Record<string, string | number | boolean>,
    tableRowLoop = false
  ): Promise<string> {
    const cache = this.activeFragmentCache;
    if (cache) {
      cancellationToken?.throwIfCancelled();
      const sig = this.staticSignature(node, enableStudioBridge);
      if (sig !== null) {
        const hit = cache.get(sig);
        if (hit !== undefined) {
          if (this.activeRenderStats) this.activeRenderStats.hits++;
          return hit;
        }
        const html = this.renderNodeUncached(
          node,
          componentResolver,
          expansionDepth,
          cancellationToken,
          enableStudioBridge,
          componentState,
          componentProps,
          tableRowLoop
        );
        cache.set(sig, html, html.length * 2 + 64);
        if (this.activeRenderStats) this.activeRenderStats.misses++;
        return html;
      }
    }
    return this.renderNodeAsyncUncached(
      node,
      componentResolver,
      expansionDepth,
      cancellationToken,
      state,
      enableStudioBridge,
      componentState,
      componentProps,
      tableRowLoop
    );
  }

  private async renderNodeAsyncUncached(
    node: ElementNode,
    componentResolver: ComponentResolver | undefined,
    expansionDepth: number,
    cancellationToken: CancellationToken | undefined,
    state: { visited: number },
    enableStudioBridge = false,
    componentState?: Record<string, string | number | boolean>,
    componentProps?: Record<string, string | number | boolean>,
    tableRowLoop = false
  ): Promise<string> {
    state.visited++;
    if (state.visited % 256 === 0) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    cancellationToken?.throwIfCancelled();

    // Custom components expand with the same recursion guard as the synchronous renderer.
    if (COMPONENT_TAG_RE.test(node.tag)) {
      if (expansionDepth >= 32) {
        return `<!-- Max component expansion depth reached for <${escapeHtml(node.tag)}> -->`;
      }
      if (componentResolver) {
        // Honor prop defaults + slots; instance attributes override defaults.
        const prepared = resolveComponentNode(componentResolver, node, componentProps);
        if (prepared) {
          return this.renderNodeAsync(
            prepared.root,
            componentResolver,
            expansionDepth + 1,
            cancellationToken,
            state,
            enableStudioBridge,
            componentState,
            prepared.props
          );
        }
      }
      let inner = "";
      for (const child of node.children) {
        cancellationToken?.throwIfCancelled();
        if (typeof child === "string") {
          state.visited++;
          if (state.visited % 256 === 0) await new Promise<void>((resolve) => setImmediate(resolve));
          cancellationToken?.throwIfCancelled();
          inner += escapeHtml(child);
        } else {
          inner += await this.renderNodeAsync(
            child,
            componentResolver,
            expansionDepth,
            cancellationToken,
            state,
            enableStudioBridge,
            componentState,
            componentProps
          );
        }
      }
      const compAttr = enableStudioBridge && node.id ? ` data-nova-id="${escapeHtml(node.id)}"` : "";
      return `<div data-nova-component="${escapeHtml(node.tag)}"${compAttr}>${inner}</div>`;
    }

    // Directives: if / for
    if (node.tag === "if") {
      const mergedScope: Record<string, any> = {
        ...this.activeStores,
        ...(componentProps || {}),
        ...(componentState || {}),
      };
      const condExpr = String(node.attributes?.condition || "").trim();
      const condResult = evaluateCondition(condExpr, mergedScope);

      const thenChildren: Array<ElementNode | string> = [];
      const elseChildren: Array<ElementNode | string> = [];

      for (const child of node.children || []) {
        if (typeof child !== "string" && child.tag === "else") {
          elseChildren.push(...(child.children || []));
        } else {
          thenChildren.push(child);
        }
      }

      // Both branches are emitted: the runtime shows the one whose condition
      // holds and re-evaluates it when the state changes - that is what makes
      // a loading state (or an error) possible without rebuilding the page.
      // The active branch is rendered inline as well, so the page is correct
      // before the runtime starts.
      const renderBranch = (children: Array<ElementNode | string>): string => {
        let branch = "";
        for (const child of children) {
          cancellationToken?.throwIfCancelled();
          if (typeof child === "string") {
            branch += escapeHtml(child);
          } else {
            branch += this.renderNode(
              child,
              componentResolver,
              expansionDepth,
              cancellationToken,
              enableStudioBridge,
              componentState,
              componentProps
            );
          }
        }
        return branch;
      };
      const thenInner = renderBranch(thenChildren);
      const elseInner = renderBranch(elseChildren);
      const active = condResult ? thenInner : elseInner;
      const bridgeAttr = enableStudioBridge && node.id ? ` data-nova-id="${escapeHtml(node.id)}"` : "";
      return (
        `<div data-nova-if="${escapeHtml(condExpr)}"${bridgeAttr} style="display: contents;">` +
        `<div data-nova-if-content>${active}</div>` +
        `<template data-nova-branch="then">${thenInner}</template>` +
        `<template data-nova-branch="else">${elseInner}</template>` +
        `</div>`
      );
    }
    if (node.tag === "for") {
      const mergedScope: Record<string, any> = {
        ...this.activeStores,
        ...(componentProps || {}),
        ...(componentState || {}),
      };
      const eachVar = String(node.attributes?.each || "item").trim();
      const inExpr = String(node.attributes?.in || "").trim();
      const virtualHeight = Number(node.attributes?.virtual);
      const isVirtual = Number.isFinite(virtualHeight) && virtualHeight > 0;
      const rawOverscan = parseInt(String(node.attributes?.overscan ?? "3"), 10);
      const virtualOverscan = Number.isFinite(rawOverscan) && rawOverscan >= 0 ? rawOverscan : 3;
      const virtualAttrs = isVirtual
        ? ` data-nova-virtual="${virtualHeight}" data-nova-virtual-overscan="${virtualOverscan}"`
        : "";

      let collection = resolveValue(inExpr, mergedScope);
      if (typeof collection === "number") {
        collection = Array.from({ length: Math.max(0, collection) }, (_, i) => i + 1);
      } else if (!Array.isArray(collection)) {
        if (collection && typeof collection === "object") {
          collection = Object.values(collection);
        } else {
          collection = [];
        }
      }

      // The loop body is rendered once and kept as a template: the runtime
      // instantiates it per item, so a list of fetched rows can appear
      // without rebuilding the page.
      const renderBody = async (items: any[] | null): Promise<string> => {
        let body = "";
        const count = items ? items.length : 1;
        for (let idx = 0; idx < count; idx++) {
          cancellationToken?.throwIfCancelled();
          const item = items ? items[idx] : undefined;
          const loopScope = {
            ...mergedScope,
            [eachVar]: item,
            index: items ? idx : undefined,
            [`${eachVar}_index`]: items ? idx : undefined,
          };
          for (const child of node.children || []) {
            cancellationToken?.throwIfCancelled();
            if (typeof child === "string") {
              body += escapeHtml(interpolateWith(child, loopScope));
            } else {
              body += await this.renderNodeAsync(
                child,
                componentResolver,
                expansionDepth,
                cancellationToken,
                state,
                enableStudioBridge,
                loopScope,
                componentProps
              );
            }
          }
        }
        return body;
      };
      // A virtual loop keeps only a small first window in the initial HTML;
      // the runtime replaces it with the rows around the viewport.
      const initialItems = isVirtual ? (collection as any[]).slice(0, 20) : (collection as any[]);
      const activeBody = await renderBody(initialItems);
      // The template keeps the loop variable unresolved, so the runtime can
      // substitute each fetched item. An empty collection at build time still
      // has a body to clone when the data arrives.
      const templateBody = await renderBody(null);
      const bridgeAttr = enableStudioBridge && node.id ? ` data-nova-id="${escapeHtml(node.id)}"` : "";
      if (tableRowLoop) {
        return (
          `<tbody data-nova-for="${escapeHtml(inExpr)}" data-nova-each="${escapeHtml(eachVar)}"${bridgeAttr} data-nova-for-table-body${virtualAttrs}>` +
          activeBody +
          `<template data-nova-for-body>${templateBody}</template>` +
          `</tbody>`
        );
      }
      return (
        `<div data-nova-for="${escapeHtml(inExpr)}" data-nova-each="${escapeHtml(eachVar)}"${bridgeAttr}${virtualAttrs} style="display: ${isVirtual ? "block" : "contents"};">` +
        `<div data-nova-for-content>${activeBody}</div>` +
        `<template data-nova-for-body>${templateBody}</template>` +
        `</div>`
      );
    }

    const headingLevel =
      node.tag === "heading" && /[1-6]/.test(String((node.attributes as Record<string, unknown>)["level"] ?? ""))
        ? "h" + String((node.attributes as Record<string, unknown>)["level"])
        : undefined;
    const elementSpec = NOVA_ELEMENT_CATALOG[node.tag];
    const htmlTag =
      node.tag === "header" && this.activeTableDepth > 0
        ? "th"
        : elementSpec
          ? (headingLevel ?? elementSpec.html)
          : "div";
    const isVoid = elementSpec ? elementSpec.void : false;
    // A script element's content is code, not text: emitted raw (still
    // interpolated), and element children are not allowed inside it.
    const isScriptTag = node.tag === "script";

    const attrs: string[] = [];
    const bindingParts: string[] = [];
    let tableController = false;
    if (enableStudioBridge && node.id) {
      attrs.push(`data-nova-id="${escapeHtml(node.id)}"`);
    }
    if (node.tag === "row") attrs.push("data-nova-row");
    else if (node.tag === "cell") attrs.push("data-nova-cell");
    else if (node.tag === "header" && this.activeTableDepth > 0) attrs.push("data-nova-header-cell");

    let mergedScope: Record<string, any> | null = null;

    // F-54: the model viewer mount. `src` routes the file to the shipped island
    // via data-nova-model-src; the fallback children keep working without JS.
    let modelSrc: string | null = null;
    let modelAlt: string | null = null;
    let modelBg: string | null = null;
    // F-54 v2: the viewer controls (camera, fov, orbit controls, camera
    // auto-rotate speed, model spin) are consumed here and emitted as one
    // options attribute; everything else stays a plain HTML attribute.
    let modelCamera: string | null = null;
    let modelFov: number | null = null;
    let modelControls = false;
    let modelAutorotate: number | null = null;
    let modelSpin: boolean | null = null;

    for (const [k, v] of Object.entries(node.attributes)) {
      cancellationToken?.throwIfCancelled();
      if (k === "content" || k === "label" || k.toLowerCase() === "style") continue;
      if (node.tag === "model") {
        const key = k.toLowerCase();
        if (key === "src" && String(v).trim()) {
          modelSrc = String(v).trim();
          continue;
        }
        if (key === "alt" && String(v).trim()) {
          modelAlt = String(v).trim();
          continue;
        }
        if (key === "background" && String(v).trim()) {
          modelBg = String(v).trim();
          continue;
        }
        if (key === "camera" && String(v).trim()) {
          modelCamera = String(v).trim();
          continue;
        }
        if (key === "fov") {
          const fovNumber = Number(String(v).trim());
          if (Number.isFinite(fovNumber) && fovNumber > 0) modelFov = fovNumber;
          continue;
        }
        if (key === "controls") {
          const raw = String(v).trim().toLowerCase();
          modelControls = raw === "" || raw === "true" || raw === "drag" || raw === "orbit";
          continue;
        }
        if (key === "autorotate") {
          const raw = String(v).trim();
          if (raw === "") {
            modelAutorotate = 2.5;
            continue;
          }
          const autorotateNumber = Number(raw);
          if (Number.isFinite(autorotateNumber) && autorotateNumber > 0) modelAutorotate = autorotateNumber;
          continue;
        }
        if (key === "spin") {
          const raw = String(v).trim().toLowerCase();
          modelSpin = raw !== "false" && raw !== "0" && raw !== "no";
          continue;
        }
      }
      // The heading level is consumed by the tag mapping, not an HTML attribute.
      if (k === "level" && node.tag === "heading") continue;
      if (node.tag === "table" && ["sort", "order", "filter", "page", "pagesize"].includes(k.toLowerCase())) {
        const key = String(v).trim();
        if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
          tableController = true;
          const marker = k.toLowerCase() === "pagesize" ? "page-size" : k.toLowerCase();
          attrs.push(`data-nova-table-${marker}="${escapeHtml(key)}"`);
        }
        continue;
      }
      if (k.toLowerCase() === "onclick") {
        const actionStr = String(v).trim();
        if (actionStr && !/^javascript:/i.test(actionStr)) {
          attrs.push(`data-nova-action="${escapeHtml(actionStr)}"`);
        }
        continue;
      }
      if (k.toLowerCase() === "onsubmit") {
        const actionStr = String(v).trim();
        if (actionStr && !/^javascript:/i.test(actionStr)) {
          attrs.push(`data-nova-submit="${escapeHtml(actionStr)}"`);
        }
        continue;
      }
      // Two-way form binding: `model: "email"` -> data-nova-model.
      if (k.toLowerCase() === "model" || k.toLowerCase() === "bind") {
        const key = String(v).trim();
        if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) attrs.push(`data-nova-model="${escapeHtml(key)}"`);
        continue;
      }
      // Form validation and optimistic form state.
      if (node.tag === "form" && (k.toLowerCase() === "validate" || k.toLowerCase() === "optimistic")) {
        const key = String(v).trim();
        if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
          if (k.toLowerCase() === "validate") {
            attrs.push(`data-nova-validate="${escapeHtml(key)}"`);
            attrs.push("novalidate");
          } else {
            attrs.push(`data-nova-optimistic="${escapeHtml(key)}"`);
          }
        }
        continue;
      }
      // Motion reference: `animation: "fadeIn, slideUp"` -> data-nv-anim.
      if (k.toLowerCase() === "animation") {
        let names = parseAnimationNames(v);
        if (this.activeMotionNames) names = names.filter((n) => this.activeMotionNames!.has(n));
        if (names.length > 0) attrs.push(`${MOTION_ATTR}="${escapeHtml(names.join(" "))}"`);
        continue;
      }
      // F-82 islands: the entry flows to the bundler via data-nova-widget-src
      // and the serialized props via data-nova-widget-props - neither leaks
      // through as a plain attribute.
      if (node.tag === "widget" && (k.toLowerCase() === "src" || k.toLowerCase() === "props")) {
        const widgetVal = String(v).trim();
        if (widgetVal) {
          attrs.push(
            k.toLowerCase() === "src"
              ? `data-nova-widget-src="${escapeHtml(widgetVal)}"`
              : `data-nova-widget-props="${escapeHtml(widgetVal)}"`
          );
        }
        continue;
      }
      // F-11 partial hydration: when an island wakes up is declarative and
      // never runs the island's code before it is needed. `eager` (the
      // default) mounts immediately; `idle` waits for a browser idle slot
      // and `visible` for the island to enter the viewport.
      if (node.tag === "widget" && k.toLowerCase() === "hydration") {
        const strategy = String(v).trim().toLowerCase();
        if (strategy === "idle" || strategy === "visible") {
          attrs.push(`data-nova-widget-hydration="${strategy}"`);
        }
        continue;
      }
      // F-84: a stylesheet's src does not leak as a plain attribute - the
      // element is a link carrying the raw entry plus the bundler marker.
      if (node.tag === "stylesheet" && k.toLowerCase() === "src") {
        const cssVal = String(v).trim();
        if (cssVal) {
          const cssEsc = escapeHtml(cssVal);
          attrs.push('rel="stylesheet"', `href="${cssEsc}"`, `data-nova-css-src="${cssEsc}"`);
        }
        continue;
      }
      const safeAttrName = sanitizeAttributeName(novaAttributeToHtmlName(k));
      if (!safeAttrName) continue;

      let rawVal = String(v);
      const varMatches = rawVal.match(INTERPOLATION_RE);
      if (varMatches) {
        attrs.push(`data-nova-tmpl-${escapeHtml(safeAttrName)}="${escapeHtml(rawVal)}"`);
        for (const match of varMatches) {
          const varName = match.slice(1, -1);
          bindingParts.push(`${safeAttrName}:${varName}`);
          const rVal = resolveValue(varName, (mergedScope ??= mergeScope(componentProps, componentState, this.activeStores)));
          if (rVal !== undefined) {
            rawVal = rawVal.split(`{${varName}}`).join(String(rVal));
          }
        }
      }

      const sanitizedVal = sanitizeAttributeValue(safeAttrName, rawVal);
      if (sanitizedVal !== "") attrs.push(`${escapeHtml(safeAttrName)}="${sanitizedVal}"`);
    }

    if (node.tag === "model" && modelSrc) {
      attrs.push(`data-nova-model-src="${sanitizeAttributeValue("src", modelSrc)}"`);
      attrs.push('role="img"', `aria-label="${escapeHtml(modelAlt ?? "3D model")}"`);
      attrs.push('style="width: 100%; aspect-ratio: 4 / 3; min-height: 10rem;"');
      // A WebGL island initializes a canvas: it mounts only when its slot
      // enters the viewport (F-11 partial hydration).
      attrs.push('data-nova-widget-hydration="visible"');
      if (modelBg) attrs.push(`data-nova-model-bg="${escapeHtml(modelBg)}"`);
      // F-54 v2: the viewer options as one JSON attribute; the shipped
      // viewer rewriter merges them into the widget props.
      const viewerOpts: Record<string, unknown> = {};
      if (modelCamera) {
        const cameraVector = sceneVector(modelCamera);
        if (cameraVector) viewerOpts.camera = cameraVector;
      }
      if (modelFov !== null) viewerOpts.fov = modelFov;
      if (modelControls) viewerOpts.controls = true;
      if (modelAutorotate !== null) viewerOpts.autorotate = modelAutorotate;
      if (modelSpin !== null) viewerOpts.spin = modelSpin;
      if (Object.keys(viewerOpts).length > 0) {
        attrs.push(`data-nova-model-opts="${escapeHtml(JSON.stringify(viewerOpts))}"`);
      }
    }

    // F-55 v1: a scene3d with at least one scene node becomes a declarative
    // scene graph. The children stop being HTML: the graph is the state the
    // shipped scene viewer builds its Three.js scene from, and the mount
    // hydrates when its slot is visible like the model viewer.
    let sceneSuppressChildren = false;
    if (node.tag === "scene3d") {
      const sceneGraph = sceneGraphFromNode(node);
      if (sceneGraph.nodes.length > 0) {
        attrs.push(`data-nova-scene-props="${escapeHtml(safeJsonForScript(sceneGraph))}"`);
        attrs.push('aria-label="3D scene"', 'role="img"');
        attrs.push('style="width: 100%; aspect-ratio: 4 / 3; min-height: 10rem;"');
        attrs.push('data-nova-widget-hydration="visible"');
        sceneSuppressChildren = true;
      }
    }

    const responsive = this.activeResponsiveDecls ? this.collectResponsiveStyles(node) : null;
    if (responsive) {
      attrs.push(`data-nv-r="${escapeHtml(responsive.selector)}"`);
    } else {
      const validStyles: string[] = [];
      for (const [k, v] of Object.entries(node.styles)) {
        cancellationToken?.throwIfCancelled();
        if (splitResponsiveStyleKey(k)) continue;
        const safeProp = sanitizeCssPropertyName(k);
        const safeVal = sanitizeCssValue(v);
        if (safeProp && safeVal) validStyles.push(`${safeProp}: ${safeVal}`);
      }
      if (validStyles.length > 0) attrs.push(`style="${validStyles.join("; ")}"`);
    }

    let content = "";
    const contentBoundVars: string[] = [];
    let contentTmpl: string | null = null;

    const rawContent = node.attributes.content !== undefined ? String(node.attributes.content) : (node.attributes.label !== undefined ? String(node.attributes.label) : null);
    if (rawContent !== null) {
      let resolvedContent = rawContent;
      const varMatches = rawContent.match(INTERPOLATION_RE);
      if (varMatches) {
        contentTmpl = rawContent;
        for (const match of varMatches) {
          const varName = match.slice(1, -1);
          if (!contentBoundVars.includes(varName)) {
            contentBoundVars.push(varName);
          }
          const rVal = resolveValue(varName, (mergedScope ??= mergeScope(componentProps, componentState, this.activeStores)));
          if (rVal !== undefined) {
            resolvedContent = resolvedContent.split(`{${varName}}`).join(String(rVal));
          }
        }
      }
      content += isScriptTag ? resolvedContent : escapeHtml(resolvedContent);
    }

    if (contentBoundVars.length > 0) {
      for (const v of contentBoundVars) {
        bindingParts.push(`content:${v}`);
      }
      if (contentTmpl) {
        attrs.push(`data-nova-tmpl="${escapeHtml(contentTmpl)}"`);
      }
    }

    if (bindingParts.length > 0) {
      attrs.push(`data-nova-bind="${escapeHtml(bindingParts.join(","))}"`);
    }
    if (tableController) attrs.push("data-nova-table");

    const attrStr = attrs.length > 0 ? " " + attrs.join(" ") : "";
    if (isVoid) return `<${htmlTag}${attrStr} />`;

    const previousTableDepth = this.activeTableDepth;
    if (node.tag === "table") this.activeTableDepth = previousTableDepth + 1;
    try {
      for (const child of sceneSuppressChildren ? [] : node.children) {
        cancellationToken?.throwIfCancelled();
        if (typeof child === "string") {
          state.visited++;
          if (state.visited % 256 === 0) await new Promise<void>((resolve) => setImmediate(resolve));
          cancellationToken?.throwIfCancelled();
          let textVal = child;
          const matches = child.match(INTERPOLATION_RE);
          if (matches) {
            for (const m of matches) {
              const varName = m.slice(1, -1);
              const rVal = resolveValue(varName, (mergedScope ??= mergeScope(componentProps, componentState, this.activeStores)));
              if (rVal !== undefined) {
                textVal = textVal.split(`{${varName}}`).join(String(rVal));
              }
            }
          }
          content += isScriptTag ? textVal : escapeHtml(textVal);
        } else if (!isScriptTag) {
          content += await this.renderNodeAsync(
            child,
            componentResolver,
            expansionDepth,
            cancellationToken,
            state,
            enableStudioBridge,
            componentState,
            componentProps,
            node.tag === "table" && child.tag === "for"
          );
        }
      }
    } finally {
      this.activeTableDepth = previousTableDepth;
    }

    const componentHtml = renderNovaComponent(node, content, mergedScope ?? null, enableStudioBridge, this.activeMotionNames);
    if (componentHtml !== null) return componentHtml;
    return `<${htmlTag}${attrStr}>${content}</${htmlTag}>`;
  }

  renderNode(
    node: ElementNode,
    componentResolver?: ComponentResolver,
    expansionDepth: number = 0,
    cancellationToken?: CancellationToken,
    enableStudioBridge = false,
    componentState?: Record<string, string | number | boolean>,
    componentProps?: Record<string, string | number | boolean>,
    tableRowLoop = false
  ): string {
    const cache = this.activeFragmentCache;
    if (cache) {
      cancellationToken?.throwIfCancelled();
      const sig = this.staticSignature(node, enableStudioBridge);
      if (sig !== null) {
        const hit = cache.get(sig);
        if (hit !== undefined) {
          if (this.activeRenderStats) this.activeRenderStats.hits++;
          return hit;
        }
        const html = this.renderNodeUncached(
          node,
          componentResolver,
          expansionDepth,
          cancellationToken,
          enableStudioBridge,
          componentState,
          componentProps,
          tableRowLoop
        );
        cache.set(sig, html, html.length * 2 + 64);
        if (this.activeRenderStats) this.activeRenderStats.misses++;
        return html;
      }
    }
    return this.renderNodeUncached(
      node,
      componentResolver,
      expansionDepth,
      cancellationToken,
      enableStudioBridge,
      componentState,
      componentProps,
      tableRowLoop
    );
  }

  /**
   * Structural signature of a fully-static subtree (GAP-PERF-01), or null when the
   * subtree cannot be cached because it contains a directive, custom component, or
   * interpolation whose output depends on state/props. Static subtrees render
   * identically for the same signature, so their HTML fragment is safely reusable.
   */
  private staticSignature(node: ElementNode, bridge: boolean): string | null {
    const memo = this.staticSigMemo!;
    const known = memo.get(node);
    if (known !== undefined) return known;
    let result: string | null;
    if (node.tag === "if" || node.tag === "for" || COMPONENT_TAG_RE.test(node.tag)) {
      result = null;
    } else if (Object.keys(node.styles).some((k) => splitResponsiveStyleKey(k) !== null)) {
      result = null;
    } else {
      const parts: string[] = [];
      let dynamic = false;
      if (bridge) parts.push(`#${node.id}`);
      parts.push(`t:${node.tag}`);
      for (const k of Object.keys(node.attributes).sort()) {
        const v = String(node.attributes[k]);
        if (v.indexOf("{") !== -1) {
          dynamic = true;
          break;
        }
        parts.push(`a:${k}=${v}`);
      }
      if (!dynamic) {
        for (const k of Object.keys(node.styles).sort()) {
          parts.push(`s:${k}=${String(node.styles[k])}`);
        }
        for (const child of node.children) {
          if (typeof child === "string") {
            if (child.indexOf("{") !== -1) {
              dynamic = true;
              break;
            }
            parts.push(`x:${child}`);
          } else {
            const cs = this.staticSignature(child, bridge);
            if (cs === null) {
              dynamic = true;
              break;
            }
            parts.push(`e:${cs}`);
          }
        }
      }
      result = dynamic ? null : parts.join("\u0001");
    }
    memo.set(node, result);
    return result;
  }

  private renderNodeUncached(
    node: ElementNode,
    componentResolver?: ComponentResolver,
    expansionDepth: number = 0,
    cancellationToken?: CancellationToken,
    enableStudioBridge = false,
    componentState?: Record<string, string | number | boolean>,
    componentProps?: Record<string, string | number | boolean>,
    tableRowLoop = false
  ): string {
    cancellationToken?.throwIfCancelled();

    // If node is a custom component, expand via componentResolver or render wrapper
    if (COMPONENT_TAG_RE.test(node.tag)) {
      if (expansionDepth >= 32) {
        return `<!-- Max component expansion depth reached for <${escapeHtml(node.tag)}> -->`;
      }
      if (componentResolver) {
        // Honor prop defaults + slots; instance attributes override defaults.
        const prepared = resolveComponentNode(componentResolver, node, componentProps);
        if (prepared) {
          return this.renderNode(
            prepared.root,
            componentResolver,
            expansionDepth + 1,
            cancellationToken,
            enableStudioBridge,
            componentState,
            prepared.props
          );
        }
      }
      const inner = node.children
        .map((child) => {
          cancellationToken?.throwIfCancelled();
          return typeof child === "string"
            ? escapeHtml(child)
            : this.renderNode(
                child,
                componentResolver,
                expansionDepth,
                cancellationToken,
                enableStudioBridge,
                componentState,
                componentProps
              );
        })
        .join("");
      const compAttr = enableStudioBridge && node.id ? ` data-nova-id="${escapeHtml(node.id)}"` : "";
      return `<div data-nova-component="${escapeHtml(node.tag)}"${compAttr}>${inner}</div>`;
    }

    // Directives: if / for
    if (node.tag === "if") {
      const mergedScope: Record<string, any> = {
        ...this.activeStores,
        ...(componentProps || {}),
        ...(componentState || {}),
      };
      const condExpr = String(node.attributes?.condition || "").trim();
      const condResult = evaluateCondition(condExpr, mergedScope);

      const thenChildren: Array<ElementNode | string> = [];
      const elseChildren: Array<ElementNode | string> = [];

      for (const child of node.children || []) {
        if (typeof child !== "string" && child.tag === "else") {
          elseChildren.push(...(child.children || []));
        } else {
          thenChildren.push(child);
        }
      }

      // Both branches are emitted: the runtime shows the one whose condition
      // holds and re-evaluates it when the state changes - that is what makes
      // a loading state (or an error) possible without rebuilding the page.
      // The active branch is rendered inline as well, so the page is correct
      // before the runtime starts.
      const renderBranch = (children: Array<ElementNode | string>): string => {
        let branch = "";
        for (const child of children) {
          cancellationToken?.throwIfCancelled();
          if (typeof child === "string") {
            branch += escapeHtml(child);
          } else {
            branch += this.renderNode(
              child,
              componentResolver,
              expansionDepth,
              cancellationToken,
              enableStudioBridge,
              componentState,
              componentProps
            );
          }
        }
        return branch;
      };
      const thenInner = renderBranch(thenChildren);
      const elseInner = renderBranch(elseChildren);
      const active = condResult ? thenInner : elseInner;
      const bridgeAttr = enableStudioBridge && node.id ? ` data-nova-id="${escapeHtml(node.id)}"` : "";
      return (
        `<div data-nova-if="${escapeHtml(condExpr)}"${bridgeAttr} style="display: contents;">` +
        `<div data-nova-if-content>${active}</div>` +
        `<template data-nova-branch="then">${thenInner}</template>` +
        `<template data-nova-branch="else">${elseInner}</template>` +
        `</div>`
      );
    }

    if (node.tag === "for") {
      const mergedScope: Record<string, any> = {
        ...this.activeStores,
        ...(componentProps || {}),
        ...(componentState || {}),
      };
      const eachVar = String(node.attributes?.each || "item").trim();
      const inExpr = String(node.attributes?.in || "").trim();
      const virtualHeight = Number(node.attributes?.virtual);
      const isVirtual = Number.isFinite(virtualHeight) && virtualHeight > 0;
      const rawOverscan = parseInt(String(node.attributes?.overscan ?? "3"), 10);
      const virtualOverscan = Number.isFinite(rawOverscan) && rawOverscan >= 0 ? rawOverscan : 3;
      const virtualAttrs = isVirtual
        ? ` data-nova-virtual="${virtualHeight}" data-nova-virtual-overscan="${virtualOverscan}"`
        : "";

      let collection = resolveValue(inExpr, mergedScope);
      if (typeof collection === "number") {
        collection = Array.from({ length: Math.max(0, collection) }, (_, i) => i + 1);
      } else if (!Array.isArray(collection)) {
        if (collection && typeof collection === "object") {
          collection = Object.values(collection);
        } else {
          collection = [];
        }
      }

      // The loop body is rendered once and kept as a template: the runtime
      // instantiates it per item, so a list of fetched rows can appear
      // without rebuilding the page.
      const renderBody = (items: any[] | null): string => {
        let body = "";
        const count = items ? items.length : 1;
        for (let idx = 0; idx < count; idx++) {
          cancellationToken?.throwIfCancelled();
          const item = items ? items[idx] : undefined;
          const loopScope = {
            ...mergedScope,
            [eachVar]: item,
            index: items ? idx : undefined,
            [`${eachVar}_index`]: items ? idx : undefined,
          };
          for (const child of node.children || []) {
            cancellationToken?.throwIfCancelled();
            if (typeof child === "string") {
              body += escapeHtml(interpolateWith(child, loopScope));
            } else {
              body += this.renderNode(
                child,
                componentResolver,
                expansionDepth,
                cancellationToken,
                enableStudioBridge,
                loopScope,
                componentProps
              );
            }
          }
        }
        return body;
      };
      const initialItems = isVirtual ? (collection as any[]).slice(0, 20) : (collection as any[]);
      const activeBody = renderBody(initialItems);
      // The template keeps the loop variable unresolved, so the runtime can
      // substitute each fetched item. An empty collection at build time still
      // has a body to clone when the data arrives.
      const templateBody = renderBody(null);
      const bridgeAttr = enableStudioBridge && node.id ? ` data-nova-id="${escapeHtml(node.id)}"` : "";
      if (tableRowLoop) {
        return (
          `<tbody data-nova-for="${escapeHtml(inExpr)}" data-nova-each="${escapeHtml(eachVar)}"${bridgeAttr} data-nova-for-table-body${virtualAttrs}>` +
          activeBody +
          `<template data-nova-for-body>${templateBody}</template>` +
          `</tbody>`
        );
      }
      return (
        `<div data-nova-for="${escapeHtml(inExpr)}" data-nova-each="${escapeHtml(eachVar)}"${bridgeAttr}${virtualAttrs} style="display: ${isVirtual ? "block" : "contents"};">` +
        `<div data-nova-for-content>${activeBody}</div>` +
        `<template data-nova-for-body>${templateBody}</template>` +
        `</div>`
      );
    }

    // Safe tag mapping: unknown tags fall back to <div>, so arbitrary/unsafe
    // tags (<script>, <iframe>, ...) can never be emitted.
    const headingLevel =
      node.tag === "heading" && /[1-6]/.test(String((node.attributes as Record<string, unknown>)["level"] ?? ""))
        ? "h" + String((node.attributes as Record<string, unknown>)["level"])
        : undefined;
    const elementSpec = NOVA_ELEMENT_CATALOG[node.tag];
    const htmlTag =
      node.tag === "header" && this.activeTableDepth > 0
        ? "th"
        : elementSpec
          ? (headingLevel ?? elementSpec.html)
          : "div";
    const isVoid = elementSpec ? elementSpec.void : false;
    // A script element's content is code, not text: emitted raw (still
    // interpolated), and element children are not allowed inside it.
    const isScriptTag = node.tag === "script";

    const attrs: string[] = [];
    const bindingParts: string[] = [];
    let tableController = false;
    if (enableStudioBridge && node.id) {
      attrs.push(`data-nova-id="${escapeHtml(node.id)}"`);
    }
    if (node.tag === "row") attrs.push("data-nova-row");
    else if (node.tag === "cell") attrs.push("data-nova-cell");
    else if (node.tag === "header" && this.activeTableDepth > 0) attrs.push("data-nova-header-cell");

    let mergedScope: Record<string, any> | null = null;

    let modelSrc: string | null = null;
    let modelAlt: string | null = null;
    let modelBg: string | null = null;
    // F-54 v2: the viewer controls (camera, fov, orbit controls, camera
    // auto-rotate speed, model spin) are consumed here and emitted as one
    // options attribute; everything else stays a plain HTML attribute.
    let modelCamera: string | null = null;
    let modelFov: number | null = null;
    let modelControls = false;
    let modelAutorotate: number | null = null;
    let modelSpin: boolean | null = null;

    for (const [k, v] of Object.entries(node.attributes)) {
      if (k === "content" || k === "label") continue; // Rendered into element inner content
      if (k === "level" && node.tag === "heading") continue; // Consumed by the tag mapping
      if (node.tag === "model") {
        const key = k.toLowerCase();
        if (key === "src" && String(v).trim()) {
          modelSrc = String(v).trim();
          continue;
        }
        if (key === "alt" && String(v).trim()) {
          modelAlt = String(v).trim();
          continue;
        }
        if (key === "background" && String(v).trim()) {
          modelBg = String(v).trim();
          continue;
        }
        if (key === "camera" && String(v).trim()) {
          modelCamera = String(v).trim();
          continue;
        }
        if (key === "fov") {
          const fovNumber = Number(String(v).trim());
          if (Number.isFinite(fovNumber) && fovNumber > 0) modelFov = fovNumber;
          continue;
        }
        if (key === "controls") {
          const raw = String(v).trim().toLowerCase();
          modelControls = raw === "" || raw === "true" || raw === "drag" || raw === "orbit";
          continue;
        }
        if (key === "autorotate") {
          const raw = String(v).trim();
          if (raw === "") {
            modelAutorotate = 2.5;
            continue;
          }
          const autorotateNumber = Number(raw);
          if (Number.isFinite(autorotateNumber) && autorotateNumber > 0) modelAutorotate = autorotateNumber;
          continue;
        }
        if (key === "spin") {
          const raw = String(v).trim().toLowerCase();
          modelSpin = raw !== "false" && raw !== "0" && raw !== "no";
          continue;
        }
      }
      // Explicitly reject raw 'style' attribute regardless of origin; styles must come from node.styles
      if (k.toLowerCase() === "style") continue;
      if (node.tag === "table" && ["sort", "order", "filter", "page", "pagesize"].includes(k.toLowerCase())) {
        const key = String(v).trim();
        if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
          tableController = true;
          const marker = k.toLowerCase() === "pagesize" ? "page-size" : k.toLowerCase();
          attrs.push(`data-nova-table-${marker}="${escapeHtml(key)}"`);
        }
        continue;
      }

      // Handle declarative action attribute: onClick -> data-nova-action
      if (k.toLowerCase() === "onclick") {
        const actionStr = String(v).trim();
        // Disallow javascript: schemes or executable payload in action name
        if (actionStr && !/^javascript:/i.test(actionStr)) {
          attrs.push(`data-nova-action="${escapeHtml(actionStr)}"`);
        }
        continue;
      }

      if (k.toLowerCase() === "onsubmit") {
        const actionStr = String(v).trim();
        if (actionStr && !/^javascript:/i.test(actionStr)) {
          attrs.push(`data-nova-submit="${escapeHtml(actionStr)}"`);
        }
        continue;
      }

      // Two-way form binding: `model: "email"` -> data-nova-model.
      if (k.toLowerCase() === "model" || k.toLowerCase() === "bind") {
        const key = String(v).trim();
        if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) attrs.push(`data-nova-model="${escapeHtml(key)}"`);
        continue;
      }
      // Form validation and optimistic form state.
      if (node.tag === "form" && (k.toLowerCase() === "validate" || k.toLowerCase() === "optimistic")) {
        const key = String(v).trim();
        if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
          if (k.toLowerCase() === "validate") {
            attrs.push(`data-nova-validate="${escapeHtml(key)}"`);
            attrs.push("novalidate");
          } else {
            attrs.push(`data-nova-optimistic="${escapeHtml(key)}"`);
          }
        }
        continue;
      }

      // Motion reference: `animation: "fadeIn, slideUp"` -> data-nv-anim.
      if (k.toLowerCase() === "animation") {
        let names = parseAnimationNames(v);
        if (this.activeMotionNames) names = names.filter((n) => this.activeMotionNames!.has(n));
        if (names.length > 0) attrs.push(`${MOTION_ATTR}="${escapeHtml(names.join(" "))}"`);
        continue;
      }

      // F-82 islands: the entry flows to the bundler via data-nova-widget-src
      // and the serialized props via data-nova-widget-props - neither leaks
      // through as a plain attribute.
      if (node.tag === "widget" && (k.toLowerCase() === "src" || k.toLowerCase() === "props")) {
        const widgetVal = String(v).trim();
        if (widgetVal) {
          attrs.push(
            k.toLowerCase() === "src"
              ? `data-nova-widget-src="${escapeHtml(widgetVal)}"`
              : `data-nova-widget-props="${escapeHtml(widgetVal)}"`
          );
        }
        continue;
      }
      // F-11 partial hydration: when an island wakes up is declarative and
      // never runs the island's code before it is needed. `eager` (the
      // default) mounts immediately; `idle` waits for a browser idle slot
      // and `visible` for the island to enter the viewport.
      if (node.tag === "widget" && k.toLowerCase() === "hydration") {
        const strategy = String(v).trim().toLowerCase();
        if (strategy === "idle" || strategy === "visible") {
          attrs.push(`data-nova-widget-hydration="${strategy}"`);
        }
        continue;
      }
      // F-84: a stylesheet's src does not leak as a plain attribute - the
      // element is a link carrying the raw entry plus the bundler marker.
      if (node.tag === "stylesheet" && k.toLowerCase() === "src") {
        const cssVal = String(v).trim();
        if (cssVal) {
          const cssEsc = escapeHtml(cssVal);
          attrs.push('rel="stylesheet"', `href="${cssEsc}"`, `data-nova-css-src="${cssEsc}"`);
        }
        continue;
      }
      const safeAttrName = sanitizeAttributeName(novaAttributeToHtmlName(k));
      if (!safeAttrName) continue;

      let rawVal = String(v);
      const varMatches = rawVal.match(INTERPOLATION_RE);
      if (varMatches) {
        attrs.push(`data-nova-tmpl-${escapeHtml(safeAttrName)}="${escapeHtml(rawVal)}"`);
        for (const match of varMatches) {
          const varName = match.slice(1, -1);
          bindingParts.push(`${safeAttrName}:${varName}`);
          const rVal = resolveValue(varName, (mergedScope ??= mergeScope(componentProps, componentState, this.activeStores)));
          if (rVal !== undefined) {
            rawVal = rawVal.split(`{${varName}}`).join(String(rVal));
          }
        }
      }

      const sanitizedVal = sanitizeAttributeValue(safeAttrName, rawVal);
      if (sanitizedVal !== "") {
        attrs.push(`${escapeHtml(safeAttrName)}="${sanitizedVal}"`);
      }
    }

    if (node.tag === "model" && modelSrc) {
      attrs.push(`data-nova-model-src="${sanitizeAttributeValue("src", modelSrc)}"`);
      attrs.push('role="img"', `aria-label="${escapeHtml(modelAlt ?? "3D model")}"`);
      attrs.push('style="width: 100%; aspect-ratio: 4 / 3; min-height: 10rem;"');
      // A WebGL island initializes a canvas: it mounts only when its slot
      // enters the viewport (F-11 partial hydration).
      attrs.push('data-nova-widget-hydration="visible"');
      if (modelBg) attrs.push(`data-nova-model-bg="${escapeHtml(modelBg)}"`);
      // F-54 v2: the viewer options as one JSON attribute; the shipped
      // viewer rewriter merges them into the widget props.
      const viewerOpts: Record<string, unknown> = {};
      if (modelCamera) {
        const cameraVector = sceneVector(modelCamera);
        if (cameraVector) viewerOpts.camera = cameraVector;
      }
      if (modelFov !== null) viewerOpts.fov = modelFov;
      if (modelControls) viewerOpts.controls = true;
      if (modelAutorotate !== null) viewerOpts.autorotate = modelAutorotate;
      if (modelSpin !== null) viewerOpts.spin = modelSpin;
      if (Object.keys(viewerOpts).length > 0) {
        attrs.push(`data-nova-model-opts="${escapeHtml(JSON.stringify(viewerOpts))}"`);
      }
    }

    // F-55 v1: a scene3d with at least one scene node becomes a declarative
    // scene graph. The children stop being HTML: the graph is the state the
    // shipped scene viewer builds its Three.js scene from, and the mount
    // hydrates when its slot is visible like the model viewer.
    let sceneSuppressChildren = false;
    if (node.tag === "scene3d") {
      const sceneGraph = sceneGraphFromNode(node);
      if (sceneGraph.nodes.length > 0) {
        attrs.push(`data-nova-scene-props="${escapeHtml(safeJsonForScript(sceneGraph))}"`);
        attrs.push('aria-label="3D scene"', 'role="img"');
        attrs.push('style="width: 100%; aspect-ratio: 4 / 3; min-height: 10rem;"');
        attrs.push('data-nova-widget-hydration="visible"');
        sceneSuppressChildren = true;
      }
    }

    const responsive = this.activeResponsiveDecls ? this.collectResponsiveStyles(node) : null;
    if (responsive) {
      attrs.push(`data-nv-r="${escapeHtml(responsive.selector)}"`);
    } else {
      const validStyles: string[] = [];
      for (const [k, v] of Object.entries(node.styles)) {
        if (splitResponsiveStyleKey(k)) continue;
        const safeProp = sanitizeCssPropertyName(k);
        const safeVal = sanitizeCssValue(v);
        if (safeProp && safeVal) {
          validStyles.push(`${safeProp}: ${safeVal}`);
        }
      }

      if (validStyles.length > 0) {
        attrs.push(`style="${validStyles.join("; ")}"`);
      }
    }

    let content = "";
    const contentBoundVars: string[] = [];
    let contentTmpl: string | null = null;

    const rawContent = node.attributes.content !== undefined ? String(node.attributes.content) : (node.attributes.label !== undefined ? String(node.attributes.label) : null);
    if (rawContent !== null) {
      let resolvedContent = rawContent;
      const varMatches = rawContent.match(INTERPOLATION_RE);
      if (varMatches) {
        contentTmpl = rawContent;
        for (const match of varMatches) {
          const varName = match.slice(1, -1);
          if (!contentBoundVars.includes(varName)) {
            contentBoundVars.push(varName);
          }
          const rVal = resolveValue(varName, (mergedScope ??= mergeScope(componentProps, componentState, this.activeStores)));
          if (rVal !== undefined) {
            resolvedContent = resolvedContent.split(`{${varName}}`).join(String(rVal));
          }
        }
      }
      content += isScriptTag ? resolvedContent : escapeHtml(resolvedContent);
    }

    if (contentBoundVars.length > 0) {
      for (const v of contentBoundVars) {
        bindingParts.push(`content:${v}`);
      }
      if (contentTmpl) {
        attrs.push(`data-nova-tmpl="${escapeHtml(contentTmpl)}"`);
      }
    }

    if (bindingParts.length > 0) {
      attrs.push(`data-nova-bind="${escapeHtml(bindingParts.join(","))}"`);
    }
    if (tableController) attrs.push("data-nova-table");

    const attrStr = attrs.length > 0 ? " " + attrs.join(" ") : "";
    if (isVoid) {
      return `<${htmlTag}${attrStr} />`;
    }

    const previousTableDepth = this.activeTableDepth;
    if (node.tag === "table") this.activeTableDepth = previousTableDepth + 1;
    try {
      for (const child of sceneSuppressChildren ? [] : node.children) {
        cancellationToken?.throwIfCancelled();
        if (typeof child === "string") {
          let textVal = child;
          const matches = child.match(INTERPOLATION_RE);
          if (matches) {
            for (const m of matches) {
              const varName = m.slice(1, -1);
              const rVal = resolveValue(varName, (mergedScope ??= mergeScope(componentProps, componentState, this.activeStores)));
              if (rVal !== undefined) {
                textVal = textVal.split(`{${varName}}`).join(String(rVal));
              }
            }
          }
          content += isScriptTag ? textVal : escapeHtml(textVal);
        } else if (!isScriptTag) {
          content += this.renderNode(
            child,
            componentResolver,
            expansionDepth,
            cancellationToken,
            enableStudioBridge,
            componentState,
            componentProps,
            node.tag === "table" && child.tag === "for"
          );
        }
      }
    } finally {
      this.activeTableDepth = previousTableDepth;
    }

    const componentHtml = renderNovaComponent(node, content, mergedScope ?? null, enableStudioBridge, this.activeMotionNames);
    if (componentHtml !== null) return componentHtml;
    return `<${htmlTag}${attrStr}>${content}</${htmlTag}>`;
  }
}

export * from "./plugin-host.js";
export { novaIconNames } from "./icons.js";
export { novaFontCatalog, findNovaFontFamily, googleFontsCssUrl, NOVA_FONT_CATALOG } from "./font-catalog.js";
export { downloadFontFile, addFontToManifest, fontSlug } from "./font-download.js";
export { readFontMetrics, metricFallbackCss, fontStackWithFallback, FALLBACK_BASELINE } from "./font-metrics.js";
export type { FontMetrics } from "./font-metrics.js";

export const MAX_SOURCE_FILE_BYTES = 5 * 1024 * 1024; // 5 MB ceiling for single source file

function countAstNodeMemory(node: ElementNode): number {
  let bytes = 128 + (node.tag ? node.tag.length * 2 : 0);
  if (node.id) bytes += node.id.length * 2;
  if (node.attributes) {
    for (const [k, v] of Object.entries(node.attributes)) {
      bytes += k.length * 2 + (typeof v === "string" ? v.length * 2 : 16);
    }
  }
  for (const child of node.children) {
    if (typeof child === "string") {
      bytes += child.length * 2;
    } else {
      bytes += countAstNodeMemory(child);
    }
  }
  return bytes;
}

export function estimateCachedParseBytes(source: string, tokens: Token[], parseResult: ParseResult): number {
  let bytes = 32 + source.length * 2;
  for (const tok of tokens) {
    bytes += 64 + (tok.value ? tok.value.length * 2 : 0);
  }
  if (parseResult.componentName) {
    bytes += parseResult.componentName.length * 2;
  }
  for (const diag of parseResult.diagnostics) {
    bytes += 128 + (diag.message ? diag.message.length * 2 : 0) + (diag.title ? diag.title.length * 2 : 0);
  }
  if (parseResult.root) {
    bytes += countAstNodeMemory(parseResult.root);
  }
  return Math.max(256, bytes);
}

interface CachedFileParse {
  contentHash: string;
  source: string;
  tokens: Token[];
  parseResult: ParseResult;
}

export interface PipelineOptions {
  enableLiveReload?: boolean;
  enableStudioBridge?: boolean;
  enableReactivity?: boolean;
  theme?: "dark" | "light" | string;
  themePreset?: string;
  themeTokens?: NovaThemeTokens;
  /** The self-hosted fonts: an @font-face per file, the first one is the page's font. */
  fonts?: NovaFontSpec[];
  /** The external library scripts injected into every page (F-81). */
  scripts?: NovaScriptSpec[];
  /** F-67 v1: session replay config, overriding the manifest's settings. */
  replay?: { enabled?: boolean; maxEvents?: number };
  customCss?: string;
  port?: number;
  projectRevision?: number;
  cancellationToken?: CancellationToken;
  entryFile?: string;
  /** The layout component of the route: the content goes into its default slot. */
  layout?: string;
  /**
   * Route-level code splitting (F-07): every route's markup becomes its own
   * file (`routes/<name>.<hash>.html`) that the runtime fetches on
   * navigation, instead of being inlined into the page. The Studio's preview
   * never splits: its templates stay inline for the element picker.
   */
  splitRoutes?: boolean;
  /**
   * F-10 v3: the previous export's route fragments, keyed by route URL.
   * A fragment whose input key still matches is used verbatim - its render
   * is skipped - so a one-page edit recompiles one route, not every route.
   */
  previousRouteFragments?: Record<string, { key: string; html: string; reused?: boolean }>;
  /**
   * F-11 v4: out-of-order streaming. When set, the entry page is handed to
   * `onShell` before any route renders, and each route fragment is pushed to
   * `onFragment` as its render finishes (completion order). Split-route files
   * are not written in this mode - the caller owns delivery.
   */
  streamRoutes?: {
    onShell(html: string): void | Promise<void>;
    onFragment(
      route: string,
      html: string,
      info: { loads: Record<string, string>; state: Record<string, unknown> }
    ): void | Promise<void>;
  };
}

/**
 * Options for a production build. `minify` strips the emitted HTML down and
 * `optimizeAssets` generates the responsive image ladder and content-hashes
 * the assets.
 */
export interface BuildOptions extends PipelineOptions {
  /** Minify the emitted HTML. */
  minify?: boolean;
  /** Generate the responsive image ladder and content-hash the assets. */
  optimizeAssets?: boolean;
  /**
   * Route-level code splitting (F-07): each route becomes its own file and
   * the inline runtime becomes one cacheable `nova.<hash>.js` chunk.
   */
  split?: boolean;
  /**
   * F-10 incremental static generation: when the project's sources have not
   * changed since the last export, the cached artifact is copied to the
   * output directory and nothing is recompiled.
   */
  incremental?: boolean;
}

export interface PipelineResult {
  success: boolean;
  html?: string;
  manifest?: NovaProjectManifest;
  graph?: ProjectGraph;
  diagnostics: Diagnostic[];
  scannedFiles: string[];
  totalTokens: number;
  entryRoot?: ElementNode;
  /** Initial state of the entry component (used for reactivity bootstrapping). */
  entryState?: Record<string, string | number | boolean>;
  /**
   * The route fragments of a split build (F-07): the file each route's
   * markup was written to, relative to the output directory. The page's
   * `window.__nova_routes` points at them.
   */
  routeFragments?: Record<string, string>;
  /**
   * F-10 v3: each route's fragment revisited with its input key and whether
   * the render was skipped because a cached fragment with the same key was
   * still valid. Keyed by URL route, persistable by the export layer.
   */
  routeFragmentInputs?: Record<
    string,
    { key: string; html: string; reused: boolean }
  >;
  /**
   * Non-fatal problems that occurred while producing the output (e.g. an image
   * ladder that could not be generated because a codec is unavailable). The
   * build still succeeded, but the caller should surface these to the user
   * instead of silently dropping the affected asset.
   */
  warnings?: string[];
  /**
   * F-10: the export was served from the ISR cache without recompiling
   * (only meaningful when the caller passed an `incremental` option).
   */
  cached?: boolean;
}

interface PendingResolver {
  revision: number;
  generation: number;
  resolve: (res: PipelineResult) => void;
  reject: (err: unknown) => void;
}

const MAX_LATEST_RESULT_CACHE_ENTRIES = 50;
const MAX_LATEST_RESULT_CACHE_BYTES = 16 * 1024 * 1024;

/** Attributes that point at a local project file. */
const ASSET_SOURCE_ATTRS = new Set(["src", "poster", "data"]);

/** The source file a document operation belongs to (for diagnostics). */
function fileNameOfOperation(op: DocumentOperation): string {
  const target = (op as { targetId?: string }).targetId;
  return target && target !== "" ? target : "source";
}

/**
 * Walks an element tree and reports `NOVA-LANG-2001` for every component
 * reference (a capitalised tag) that no component in the project defines.
 * A typo in a component name otherwise renders as an empty `<div>`.
 */
/**
 * Walks an element tree and reports whether any node has a declarative action.
 * Actions are dispatched by the runtime, so a page with an action and no state
 * still needs the reactivity script.
 */
function treeHasRuntimeActions(root: ElementNode): boolean {
  const visit = (node: ElementNode): boolean => {
    for (const key of Object.keys(node.attributes ?? {})) {
      const name = key.toLowerCase();
      if (name === "onclick" || name === "onsubmit") return true;
    }
    for (const child of node.children ?? []) {
      if (typeof child === "string") continue;
      if (visit(child)) return true;
    }
    return false;
  };
  return visit(root);
}

function collectUnknownComponentDiagnostics(
  root: ElementNode,
  known: Set<string>,
  revision: number
): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  const seen = new Set<string>();
  const visit = (node: ElementNode): void => {
    const tag = node.tag ?? "";
    if (/^[A-Z]/.test(tag) && !known.has(tag) && !seen.has(tag)) {
      seen.add(tag);
      diagnostics.push({
        id: `diag-unknown-component-${tag}`,
        code: DiagnosticCodes.LANG_UNKNOWN_NAME,
        severity: "warning",
        impact: "degraded",
        recovery: "needs-user-action",
        origin: "nova-project-pipeline",
        title: "Unknown name",
        message: `The component '${tag}' is used here but no component with that name is defined in the project.`,
        fingerprint: `fp:${DiagnosticCodes.LANG_UNKNOWN_NAME}:${tag}`,
        projectRevision: revision,
        primary: { uri: "", start: 0, end: 0 },
      });
    }
    for (const child of node.children ?? []) {
      if (typeof child === "string") continue;
      visit(child);
    }
  };
  visit(root);
  return diagnostics;
}

/**
 * Walks an element tree and reports `NOVA-PROJ-3002` for every referenced
 * local asset that does not exist on disk. A typo in an `src` attribute is a
 * warning here: the preview will simply show a broken image.
 */
function collectMissingAssetDiagnostics(
  projectDir: string,
  root: ElementNode,
  revision: number
): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  const seen = new Set<string>();
  const visit = (node: ElementNode): void => {
    for (const [key, value] of Object.entries(node.attributes ?? {})) {
      if (!ASSET_SOURCE_ATTRS.has(key)) continue;
      if (typeof value !== "string" || value === "") continue;
      if (/^(https?:|data:|\/\/|#)/i.test(value)) continue;
      const rel = value.startsWith("/") ? value.slice(1) : value;
      if (seen.has(rel)) continue;
      seen.add(rel);
      let abs: string;
      try {
        abs = assertPathInside(projectDir, rel, "Asset reference");
      } catch {
        continue;
      }
      if (fs.existsSync(abs) && fs.statSync(abs).isFile()) continue;
      diagnostics.push({
        id: `diag-missing-asset-${rel}`,
        code: DiagnosticCodes.PROJ_ASSET_NOT_FOUND,
        severity: "warning",
        impact: "degraded",
        recovery: "needs-user-action",
        origin: "nova-project-pipeline",
        title: "Referenced asset not found",
        message: `The element references '${rel}', but that file does not exist in the project.`,
        fingerprint: `fp:${DiagnosticCodes.PROJ_ASSET_NOT_FOUND}:${rel}`,
        projectRevision: revision,
        primary: { uri: rel, start: 0, end: 0 },
      });
    }
    for (const child of node.children ?? []) {
      if (typeof child === "string") continue;
      visit(child);
    }
  };
  visit(root);
  return diagnostics;
}

/**
 * Walks an element tree and reports `NOVA-MOT-1002` for every `animation`
 * attribute that references an animation name absent from the motion document.
 * Non-blocking: unknown references simply never play.
 */
function collectUnknownAnimationDiagnostics(
  root: ElementNode | undefined,
  motionNames: Set<string>,
  revision: number,
  uri: string
): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  if (!root) return diagnostics;
  const stack: Array<ElementNode | string> = [root];
  const visited = new Set<string>();
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node || typeof node !== "object") continue;
    if (node.id) {
      if (visited.has(node.id)) continue;
      visited.add(node.id);
    }
    const anim = node.attributes ? node.attributes.animation : undefined;
    if (anim !== undefined) {
      for (const name of parseAnimationNames(anim)) {
        if (!motionNames.has(name)) {
          diagnostics.push({
            id: `diag-motion-unknown-${node.id}-${name}`,
            code: DiagnosticCodes.MOT_UNKNOWN_ANIMATION,
            severity: "warning",
            impact: "degraded",
            recovery: "continue",
            origin: "nova-project-pipeline",
            title: "Unknown animation reference",
            message: `Element references animation '${name}' which is not defined in the motion document.`,
            fingerprint: `fp:${DiagnosticCodes.MOT_UNKNOWN_ANIMATION}:${uri}:${name}`,
            projectRevision: revision,
            primary: { uri, start: 0, end: 0 },
          });
        }
      }
    }
    if (Array.isArray(node.children)) {
      for (const child of node.children) {
        if (typeof child === "string") continue;
        stack.push(child);
      }
    }
  }
  return diagnostics;
}

export class ProjectPipeline {
  private static parseCache = new BoundedLRUCache<string, CachedFileParse>(100, 10 * 1024 * 1024);
  private static queue = new CoalescingTaskQueue({
    maxActiveJobs: 1,
    maxPendingKeys: 50,
    onEvicted: (key, revision, reason) => {
      ProjectPipeline.handleQueueEviction(key, revision, reason);
    },
  });
  private static globalRevision = 1;
  private static cacheGeneration = 0;
  private static activeJobs = new Map<string, { revision: number; cts: CancellationTokenSource; generation: number }>();
  private static pendingResolvers = new Map<string, PendingResolver[]>();
  private static latestCompletedResults = new BoundedLRUCache<string, { revision: number; result: PipelineResult }>(
    MAX_LATEST_RESULT_CACHE_ENTRIES,
    MAX_LATEST_RESULT_CACHE_BYTES,
  );
  private static _compilationRunCount = 0;
  /**
   * Cross-compile incremental-render cache (GAP-PERF-01). Static subtree HTML
   * fragments are reused across edits so only structurally-changed subtrees are
   * re-rendered. Bounded so it cannot grow without limit.
   */
  private static renderFragmentCache = new BoundedLRUCache<string, string>(512, 8 * 1024 * 1024);
  private static renderCacheStats: RenderCacheStats = { hits: 0, misses: 0 };

  /** Hit/miss counters for the incremental-render fragment cache. */
  public static getRenderCacheStats(): RenderCacheStats {
    return { ...ProjectPipeline.renderCacheStats };
  }

  /**
   * The pipeline's memory-holding caches. Exposed so the memory governor
   * (RT-02) can trim them under pressure — the governor never sees, and can
   * never touch, project source files.
   */
  public static getMemoryCaches(): {
    parse: BoundedLRUCache<string, CachedFileParse>;
    render: BoundedLRUCache<string, string>;
  } {
    return {
      parse: ProjectPipeline.parseCache,
      render: ProjectPipeline.renderFragmentCache,
    };
  }

  public static resetRenderCacheStats(): void {
    ProjectPipeline.renderCacheStats.hits = 0;
    ProjectPipeline.renderCacheStats.misses = 0;
  }

  public static clearRenderCache(): void {
    ProjectPipeline.renderFragmentCache.clear();
  }

  public static get compilationRunCount(): number {
    return ProjectPipeline._compilationRunCount;
  }

  public static resetCompilationRunCount(): void {
    ProjectPipeline._compilationRunCount = 0;
  }

  public static getNextRevision(): number {
    return ++ProjectPipeline.globalRevision;
  }

  private static setPendingResolverList(normDir: string, list: PendingResolver[]): void {
    if (list.length > 0) {
      ProjectPipeline.pendingResolvers.set(normDir, list);
    } else {
      ProjectPipeline.pendingResolvers.delete(normDir);
    }
  }

  private static removePendingResolver(normDir: string, target: PendingResolver): void {
    const current = ProjectPipeline.pendingResolvers.get(normDir);
    if (!current) return;
    ProjectPipeline.setPendingResolverList(normDir, current.filter((item) => item !== target));
  }

  private static makeCancelledResult(normDir: string, revision: number, reason: string): PipelineResult {
    return {
      success: false,
      diagnostics: [
        {
          id: `diag-cancelled-${revision}-${ProjectPipeline.cacheGeneration}`,
          code: DiagnosticCodes.RUN_EXCEPTION,
          severity: "warning",
          impact: "blocking",
          recovery: "retryable",
          origin: "nova-project-pipeline",
          title: "Compilation cancelled",
          message: reason,
          fingerprint: `fp:cancelled:${normDir}:${revision}:${ProjectPipeline.cacheGeneration}`,
          projectRevision: revision,
        },
      ],
      scannedFiles: [],
      totalTokens: 0,
    };
  }

  private static cacheCompletedResult(normDir: string, revision: number, result: PipelineResult, generation: number): void {
    // A job that began before clearCache() must never repopulate the cleared cache.
    if (generation !== ProjectPipeline.cacheGeneration) return;

    const latest = ProjectPipeline.latestCompletedResults.get(normDir);
    if (latest && revision < latest.revision) return;

    let graphBytes = 0;
    if (result.graph) {
      for (const componentName of result.graph.getComponentNames()) {
        const symbol = result.graph.getComponent(componentName);
        if (!symbol) continue;
        graphBytes += componentName.length * 2 + symbol.uri.length * 2;
        graphBytes += symbol.dependencies.reduce((sum, dependency) => sum + dependency.length * 2, 0);
        graphBytes += countAstNodeMemory(symbol.root);
      }
    }
    if (result.entryRoot) {
      // May overlap with the entry component held by the graph; deliberate overestimation is safer.
      graphBytes += countAstNodeMemory(result.entryRoot);
    }
    let manifestBytes = 0;
    if (result.manifest) {
      try {
        manifestBytes = JSON.stringify(result.manifest).length * 2;
      } catch {
        manifestBytes = MAX_LATEST_RESULT_CACHE_BYTES;
      }
    }

    const estimatedBytes = 512
      + (result.html?.length ?? 0) * 2
      + result.scannedFiles.reduce((sum, file) => sum + file.length * 2, 0)
      + result.diagnostics.reduce((sum, item) => sum + 128 + item.message.length * 2 + (item.title?.length ?? 0) * 2, 0)
      + graphBytes
      + manifestBytes;

    // Do not retain an oversized new result or accidentally leave an older result as current.
    if (estimatedBytes > MAX_LATEST_RESULT_CACHE_BYTES) {
      ProjectPipeline.latestCompletedResults.delete(normDir);
      return;
    }
    ProjectPipeline.latestCompletedResults.set(normDir, { revision, result }, estimatedBytes);
  }

  /**
   * Invalidates the active compile state after a source/theme/route edit.
   * Unlike clearCache(), this deliberately preserves the content-hash parse cache: the pipeline
   * already re-parses a file only when its content hash changes, so retaining the cache lets
   * unchanged files be reused instead of forcing a full-project reparse on every keystroke-save.
   */
  public static invalidateProject(): void {
    ProjectPipeline.resetPipelineState(false);
  }

  public static clearCache(): void {
    ProjectPipeline.resetPipelineState(true);
  }

  private static resetPipelineState(clearParseCache: boolean): void {
    // Generation invalidation prevents already-running async jobs from writing stale cache data
    // or settling callers submitted after this reset.
    ProjectPipeline.cacheGeneration++;
    if (clearParseCache) {
      ProjectPipeline.parseCache.clear();
      ProjectPipeline.renderFragmentCache.clear();
      ProjectPipeline.resetRenderCacheStats();
    }
    ProjectPipeline.latestCompletedResults.clear();

    for (const [, job] of ProjectPipeline.activeJobs) {
      job.cts.cancel();
    }

    // Settle callers before clearing the resolver map. Resolver wrappers are idempotent and
    // unregister caller cancellation listeners as they settle.
    for (const [normDir, resolvers] of ProjectPipeline.pendingResolvers) {
      for (const item of resolvers) {
        item.resolve(ProjectPipeline.makeCancelledResult(
          normDir,
          item.revision,
          "Compilation was cancelled because the pipeline cache was cleared.",
        ));
      }
    }
    ProjectPipeline.pendingResolvers.clear();

    // Pending queue jobs notify their eviction handler; the resolver map is already empty, while
    // active jobs are allowed to exit through their normal finally blocks.
    ProjectPipeline.queue.clear();
  }

  private static handleQueueEviction(
    key: string,
    revision: number,
    reason?: "superseded" | "evicted" | "cleared"
  ): void {
    const normDir = path.resolve(key);
    const currentList = ProjectPipeline.pendingResolvers.get(normDir) || [];
    const remaining: PendingResolver[] = [];
    const active = ProjectPipeline.activeJobs.get(normDir);
    const activeRevision = active?.generation === ProjectPipeline.cacheGeneration
      ? active.revision
      : Number.NEGATIVE_INFINITY;

    for (const item of currentList) {
      if (item.generation !== ProjectPipeline.cacheGeneration) {
        item.resolve(ProjectPipeline.makeCancelledResult(
          normDir,
          item.revision,
          "Compilation was cancelled because the pipeline cache was reset.",
        ));
      } else if (item.revision <= activeRevision) {
        // Callers already covered by a real active job must remain attached to it.
        remaining.push(item);
      } else if (item.revision <= revision) {
        // A task dropped because a newer revision replaced it is "superseded";
        // a task dropped by the pending-key cap is an eviction (capacity).
        const isSuperseded = reason === "superseded";
        const isExactEviction = item.revision === revision && !isSuperseded;
        item.resolve({
          success: false,
          diagnostics: [
            {
              id: `diag-evicted-${item.revision}-${revision}`,
              code: DiagnosticCodes.PERF_BUDGET_EXCEEDED,
              severity: isExactEviction ? "error" : "warning",
              impact: isExactEviction ? "blocking" : "advisory",
              recovery: "retryable",
              origin: "nova-project-pipeline",
              title: isExactEviction ? "Queue capacity exceeded" : "Compilation superseded",
              message: isSuperseded
                ? `Request for revision ${item.revision} was superseded by newer queued revision ${revision} before it ran.`
                : isExactEviction
                ? `Compilation request for '${normDir}' (revision ${revision}) was evicted from queue due to concurrency limits.`
                : `Request for revision ${item.revision} could not be satisfied because newer queued revision ${revision} was evicted before it ran.`,
              fingerprint: `fp:${DiagnosticCodes.PERF_BUDGET_EXCEEDED}:${normDir}:evicted:${item.revision}:${revision}`,
              projectRevision: item.revision,
            },
          ],
          scannedFiles: [],
          totalTokens: 0,
        });
      } else {
        remaining.push(item);
      }
    }
    ProjectPipeline.setPendingResolverList(normDir, remaining);
  }

  public static getLatestCompletedResult(projectDir: string, entryFile?: string): PipelineResult | undefined {
    const key = entryFile ? `${path.resolve(projectDir)}::${entryFile}` : path.resolve(projectDir);
    return ProjectPipeline.latestCompletedResults.get(key)?.result;
  }

  public static runSync(projectDir: string, options: PipelineOptions = {}): PipelineResult {
    ProjectPipeline._compilationRunCount++;
    const revision = options.projectRevision ?? ProjectPipeline.globalRevision;
    const diagnostics: Diagnostic[] = [];

    const manifestPath = path.join(projectDir, "nova.project.json");
    if (!fs.existsSync(manifestPath)) {
      diagnostics.push({
        id: "diag-no-manifest",
        code: DiagnosticCodes.PROJ_MALFORMED_FORMAT,
        severity: "error",
        impact: "blocking",
        recovery: "needs-user-action",
        origin: "nova-project-pipeline",
        title: "Missing project manifest",
        message: `No 'nova.project.json' found in ${projectDir}`,
        fingerprint: `fp:${DiagnosticCodes.PROJ_MALFORMED_FORMAT}:nova.project.json:missing`,
        projectRevision: revision,
        primary: { uri: "nova.project.json", start: 0, end: 0 },
      });
      return {
        success: false,
        diagnostics,
        scannedFiles: [],
        totalTokens: 0,
      };
    }

    let rawJson: unknown;
    try {
      rawJson = JSON.parse(fs.readFileSync(manifestPath, "utf-8"));
    } catch {
      diagnostics.push({
        id: "diag-json-parse",
        code: DiagnosticCodes.PROJ_MALFORMED_FORMAT,
        severity: "error",
        impact: "blocking",
        recovery: "needs-user-action",
        origin: "nova-project-pipeline",
        title: "Malformed manifest JSON",
        message: "Failed to parse 'nova.project.json' as JSON.",
        fingerprint: `fp:${DiagnosticCodes.PROJ_MALFORMED_FORMAT}:nova.project.json:syntax`,
        projectRevision: revision,
        primary: { uri: "nova.project.json", start: 0, end: 0 },
      });
      return {
        success: false,
        diagnostics,
        scannedFiles: [],
        totalTokens: 0,
      };
    }

    const manifestVal = validateProjectManifest(rawJson, "nova.project.json", revision);
    diagnostics.push(...manifestVal.diagnostics);

    if (!manifestVal.valid || !manifestVal.manifest) {
      return {
        success: false,
        diagnostics,
        scannedFiles: [],
        totalTokens: 0,
      };
    }

    const manifest = manifestVal.manifest;

    const motionVal = validateMotion((rawJson as Record<string, unknown>).motion, "nova.project.json", revision);
    diagnostics.push(...motionVal.diagnostics);
    if (!motionVal.valid) {
      return {
        success: false,
        diagnostics,
        manifest,
        scannedFiles: [],
        totalTokens: 0,
      };
    }
    const projectMotion = motionVal.motion;

    // The API contract: what each endpoint returns. The runtime checks every
    // answer against it, so a backend that changed its shape is reported.
    const contractResult = loadProjectContract(projectDir, manifest.contract, revision);
    diagnostics.push(...contractResult.diagnostics);
    const projectContract = contractResult.contract;
    // The real-time streams: the SSE endpoints whose events invalidate queries.
    const projectRealtime: NovaRealtimeConfig | undefined =
      manifest.realtime && Array.isArray(manifest.realtime.streams) && manifest.realtime.streams.length > 0
        ? { streams: manifest.realtime.streams }
        : undefined;

    const entrySpec = options.entryFile || manifest.entry;
    let entryFile: string;
    try {
      entryFile = assertPathInside(projectDir, entrySpec, "Manifest entry");
    } catch (err) {
      diagnostics.push({
        id: "diag-entry-escapes",
        code: DiagnosticCodes.PROJ_INVALID_CONFIG,
        severity: "error",
        impact: "blocking",
        recovery: "needs-user-action",
        origin: "nova-project-pipeline",
        title: "Manifest entry escapes project root",
        message: String(err),
        fingerprint: `fp:${DiagnosticCodes.PROJ_INVALID_CONFIG}:nova.project.json:entry-escape`,
        projectRevision: revision,
        primary: { uri: "nova.project.json", start: 0, end: 0 },
      });
      return {
        success: false,
        diagnostics,
        manifest,
        scannedFiles: [],
        totalTokens: 0,
      };
    }

    if (!fs.existsSync(entryFile)) {
      diagnostics.push({
        id: "diag-entry-missing",
        code: DiagnosticCodes.PROJ_INVALID_CONFIG,
        severity: "error",
        impact: "blocking",
        recovery: "needs-user-action",
        origin: "nova-project-pipeline",
        title: "Manifest entry file not found",
        message: `Entry file '${manifest.entry}' not found.`,
        fingerprint: `fp:${DiagnosticCodes.PROJ_INVALID_CONFIG}:nova.project.json:entry-missing`,
        projectRevision: revision,
        primary: { uri: "nova.project.json", start: 0, end: 0 },
      });
      return {
        success: false,
        diagnostics,
        manifest,
        scannedFiles: [],
        totalTokens: 0,
      };
    }

    const graph = new ProjectGraph();
    const novaFiles = findNovaFiles(projectDir, projectDir);
    // Avoid appending the resolved entry file twice (its spelling may differ, and case-insensitive
    // filesystems would otherwise treat the same file as two distinct entries).
    if (!novaFiles.some((f) => pathsReferToSameFile(f, entryFile))) {
      novaFiles.push(entryFile);
    }

    let totalTokens = 0;
    let entryComponentName: string | undefined;
    let entryRoot: ElementNode | undefined;
    /** Every `load("...")` of the project, with the file that declares it. */
    const dataSources: { url: string; uri: string }[] = [];

    for (const filePath of novaFiles) {
      options.cancellationToken?.throwIfCancelled();

      const relPath = path.relative(projectDir, filePath).replace(/\\/g, "/");

      const stat = fs.statSync(filePath);
      if (stat.size > MAX_SOURCE_FILE_BYTES) {
        diagnostics.push({
          id: `diag-oversized-file-${path.basename(filePath)}`,
          code: DiagnosticCodes.PERF_BUDGET_EXCEEDED,
          severity: "error",
          impact: "blocking",
          recovery: "needs-user-action",
          origin: "nova-project-pipeline",
          title: "Source file exceeds budget",
          message: `Source file '${relPath}' (${stat.size} bytes) exceeds maximum allowed size of 5 MB.`,
          fingerprint: `fp:${DiagnosticCodes.PERF_BUDGET_EXCEEDED}:${relPath}:oversized`,
          projectRevision: revision,
          primary: { uri: relPath, start: 0, end: 0 },
        });
        continue;
      }

      const source = fs.readFileSync(filePath, "utf-8");
      // SHA-256 content-hash caching for 100% reliable auto-invalidation
      const contentHash = crypto.createHash("sha256").update(source, "utf-8").digest("hex");

      let cached = ProjectPipeline.parseCache.get(filePath);
      if (!cached || cached.contentHash !== contentHash) {
        // GAP-PERF-02: when a previous parse exists, retokenize only the changed
        // region and reuse the unchanged prefix/suffix token runs.
        const tokens = cached
          ? incrementalTokenize(cached.source, cached.tokens, source, options.cancellationToken).tokens
          : new Tokenizer(source).tokenize(options.cancellationToken);
        const parser = new Parser(tokens, relPath, 1, revision);
        const parseResult = parser.parse(options.cancellationToken);
        cached = {
          contentHash,
          source,
          tokens,
          parseResult,
        };
        const estBytes = estimateCachedParseBytes(source, tokens, parseResult);
        ProjectPipeline.parseCache.set(filePath, cached, estBytes);
      }

      totalTokens += cached.tokens.length;
      // Refresh projectRevision on cached diagnostics so they reflect active compile's revision
      const refreshedDiagnostics = cached.parseResult.diagnostics.map((d) => ({
        ...d,
        projectRevision: revision,
      }));
      diagnostics.push(...refreshedDiagnostics);

      // The data sources of this file: the contract says what they return.
      for (const state of cached.parseResult.state ?? []) {
        if (state.load !== undefined) {
          dataSources.push({ url: state.load, uri: relPath });
        }
      }

      // Accessibility analysis (GAP-LANG-03): non-blocking warnings for a11y gaps
      if (cached.parseResult.root) {
        diagnostics.push(
          ...collectAccessibilityDiagnostics(cached.parseResult.root, relPath, 1, revision)
        );
      }

      if (filePath === entryFile) {
        entryComponentName = cached.parseResult.componentName;
        entryRoot = cached.parseResult.root;
      }

      if (cached.parseResult.root && cached.parseResult.componentName) {
        const regResult = graph.registerComponent(
          relPath,
          cached.parseResult.componentName,
          cached.parseResult.root,
          revision,
          options.cancellationToken
        );
        diagnostics.push(...regResult.diagnostics);
      }
    }

    // EXT-01: declarative plugin components join the graph before validation,
    // so pages can use them exactly like a `.nv` component and every route
    // render (split export, SSR, dev preview) sees them.
    const pluginComponents = discoverPluginComponents(
      projectDir,
      Object.keys(manifest.packages ?? {}),
      revision
    );
    diagnostics.push(...pluginComponents.diagnostics);
    for (const contribution of pluginComponents.components) {
      const registry = createComponentRegistry();
      const registered = registry.register(contribution.spec);
      diagnostics.push(...registered.diagnostics);
      if (registered.success) diagnostics.push(...registry.registerInto(graph));
    }
    const graphValidation = graph.validateGraph(entryComponentName, revision, options.cancellationToken);
    diagnostics.push(...graphValidation.diagnostics);

    // A data source the contract does not cover is not checked at runtime,
    // A plugin-scheme data source must name a package and an operation; the
    // broader contract gap check runs next (F-19).
    diagnostics.push(...collectPluginSourceDiagnostics(dataSources));
    // so the gap is reported (F-19).
    for (const uncovered of collectUncoveredDataSources(projectContract, dataSources)) {
      diagnostics.push({
        id: `diag-uncovered-data-source-${uncovered.uri}-${uncovered.url}`,
        code: DiagnosticCodes.PROJ_UNCOVERED_DATA_SOURCE,
        severity: "warning",
        impact: "advisory",
        recovery: "continue",
        origin: "nova-project-pipeline",
        title: "Data source is not covered by the contract",
        message: `The data source '${uncovered.url}' in '${uncovered.uri}' has no entry in the API contract, so its response is not checked.`,
        fingerprint: `fp:${DiagnosticCodes.PROJ_UNCOVERED_DATA_SOURCE}:${uncovered.uri}:${uncovered.url}`,
        projectRevision: revision,
        primary: { uri: uncovered.uri, start: 0, end: 0 },
      });
    }

    if (projectMotion && graph) {
      const motionNames = new Set(projectMotion.animations.map((a) => a.name));
      diagnostics.push(
        ...collectUnknownAnimationDiagnostics(entryRoot, motionNames, revision, entryFile)
      );
      for (const compName of graph.getComponentNames()) {
        const sym = graph.getComponent(compName);
        if (sym) {
          diagnostics.push(
            ...collectUnknownAnimationDiagnostics(sym.root, motionNames, revision, sym.uri)
          );
        }
      }
    }

    // Referenced local assets that do not exist (PROJ-3002): a typo in an
    // image/video/audio src would otherwise only show up as a broken preview.
    if (entryRoot) {
      diagnostics.push(...collectMissingAssetDiagnostics(projectDir, entryRoot, revision));
      diagnostics.push(
        ...collectUnknownComponentDiagnostics(
          entryRoot,
          new Set(graph ? graph.getComponentNames() : []),
          revision
        )
      );
    }

    const hasErrors = diagnostics.some((d) => d.severity === "error");
    if (hasErrors || !entryRoot) {
      return {
        success: false,
        manifest,
        graph,
        diagnostics,
        scannedFiles: novaFiles,
        totalTokens,
        entryRoot,
      };
    }

    let entryState: Record<string, string | number | boolean> | undefined;
    let entryLoads: Record<string, string> = {};
    if (entryFile && ProjectPipeline.parseCache.has(entryFile)) {
      const entryCached = ProjectPipeline.parseCache.get(entryFile);
      if (entryCached?.parseResult.state && entryCached.parseResult.state.length > 0) {
        const built = initialStateOf(entryCached.parseResult.state);
        entryState = built.state as Record<string, string | number | boolean>;
        entryLoads = built.loads;
      }
    }

    const compiler = new WebCompiler();
    const effectiveTheme = options.theme || manifest.settings?.theme || "dark";
    const effectiveTokens = options.themeTokens || manifest.settings?.themeTokens;
    const effectivePreset = options.themePreset || manifest.settings?.themePreset;
    const effectiveFonts = options.fonts || manifest.settings?.fonts;
    const effectiveScripts = options.scripts || manifest.settings?.scripts;
    // A route can name a layout component: the route's content goes into the
    // layout's default slot, so the chrome is written once.
    let treeToRender = entryRoot;
    if (options.layout && graph) {
      const layoutDefinition = graph.getComponent(options.layout);
      if (layoutDefinition) {
        treeToRender = fillSlots(layoutDefinition.root, { default: [entryRoot] });
      }
    }
    const hasRoutes =
      !!manifest.routes && typeof manifest.routes === "object" && Object.keys(manifest.routes).length > 0;
    const html = compiler.compileToHtml(treeToRender, {
      title: manifest.name,
      enableLiveReload: options.enableLiveReload,
      enableStudioBridge: options.enableStudioBridge,
      enableReactivity:
        entryState !== undefined || options.enableReactivity || treeHasRuntimeActions(treeToRender),
      state: entryState,
      loads: entryLoads,
      theme: effectiveTheme,
      themePreset: effectivePreset,
      themeTokens: effectiveTokens,
      fonts: effectiveFonts,
      scripts: effectiveScripts,
      stores: manifest.stores,
      contract: projectContract,
      realtime: projectRealtime,
      customCss: options.customCss,
      port: options.port,
      componentResolver: (name) => graph.getComponent(name)?.root,
      cancellationToken: options.cancellationToken,
      fragmentCache: ProjectPipeline.renderFragmentCache,
      renderStats: ProjectPipeline.renderCacheStats,
      motion: projectMotion,
    });

    // The routes: every route's markup is emitted as a template, so the
    // runtime can switch the route without a reload. The exported app is where
    // this matters: the Studio's preview consumes the clicks (the element
    // picker), but the exported app is a normal page. A split build (F-07)
    // writes each route as its own file instead, and the runtime fetches it.
    let htmlWithRoutes = html;
    const routeFragments: Record<string, string> = {};
    if (hasRoutes && graph) {
      const templates: string[] = [];
      const routeInfos: Record<
        string,
        { src?: string; loads: Record<string, string>; state: Record<string, unknown> }
      > = {};
      const usedSlugs = new Set<string>();
      for (const [route, file] of Object.entries(manifest.routes!)) {
        if (typeof file !== "string" || file.length === 0) continue;
        const componentName = path.basename(file).replace(/\.nv$/i, "");
        const routeRoot = graph.getComponent(componentName)?.root;
        if (!routeRoot) continue;
        const routeAbs = path.resolve(projectDir, file);
        const routeState = ProjectPipeline.parseCache.get(routeAbs)?.parseResult.state;
        const built = initialStateOf(routeState);
        const routeHtml = compiler.renderNode(
          routeRoot,
          (name: string) => graph.getComponent(name)?.root,
          0,
          undefined,
          options.enableStudioBridge === true,
          built.state as Record<string, string | number | boolean>,
          undefined
        );
        const info: {
          src?: string;
          loads: Record<string, string>;
          state: Record<string, unknown>;
        } = { loads: built.loads, state: built.state };
        if (options.splitRoutes === true) {
          const fragmentPath = routeFragmentPath(route, routeHtml, usedSlugs);
          routeFragments[fragmentPath] = routeHtml;
          info.src = fragmentPath;
        } else {
          templates.push(`<template data-nova-route="${escapeHtml(route)}">${routeHtml}</template>`);
        }
        routeInfos[route] = info;
      }
      if (Object.keys(routeInfos).length > 0) {
        const script = `<script>window.__nova_routes=${safeJsonForScript(routeInfos)};</script>`;
        htmlWithRoutes = html.includes("</body>")
          ? html.replace("</body>", `${templates.join("")}\n${script}\n</body>`)
          : html + templates.join("") + script;
      }
    }

    return {
      success: true,
      html: htmlWithRoutes,
      manifest,
      graph,
      diagnostics,
      scannedFiles: novaFiles,
      totalTokens,
      entryRoot,
      entryState,
      routeFragments,
    };
  }

  /**
   * F-10 v3: the input key of one route fragment: the route file's content,
   * every other parsed source file's content (the shared component graph and
   * the pages), and the flags that shape route HTML. A stable key means the
   * previous fragment still describes this render exactly; a changed key in
   * one route's own file recompiles only that route. Time and theme do not
   * enter: route fragments are rendered theme-less (the page shell applies
   * the theme), and the pipeline itself uses no wall-clock input.
   */
  private static routeFragmentInputKey(
    projectDir: string,
    routeAbs: string,
    enableStudioBridge: boolean,
    excludeAbs: Set<string> = new Set(),
    pluginFingerprint = ""
  ): string {
    const hash = crypto.createHash("sha256");
    hash.update(`flags:${enableStudioBridge ? "bridge" : "plain"}`);
    // A plugin's declarative components are shared inputs of every route, so
    // editing its manifest must invalidate the cached fragments.
    hash.update(`plugins:${pluginFingerprint}`);
    const routeRel = path.relative(projectDir, routeAbs).replace(/\\/g, "/");
    let routeHash = "unreadable";
    try {
      routeHash = crypto.createHash("sha256").update(fs.readFileSync(routeAbs)).digest("hex");
    } catch {}
    hash.update(`route:${routeRel}:${routeHash}`);
    const others: string[] = [];
    for (const abs of ProjectPipeline.parseCache.snapshotKeys()) {
      // The route's own file is covered by `routeHash`; the sibling routes are
      // another route's render inputs, not this one's - their edits must not
      // recompile this route. What remains in the fingerprint is exactly the
      // shared component graph the fragment's render walks through.
      if (abs === routeAbs || excludeAbs.has(abs)) continue;
      const cachedParse = ProjectPipeline.parseCache.get(abs);
      if (!cachedParse) continue;
      const rel = path.relative(projectDir, abs).replace(/\\/g, "/");
      others.push(`${rel}:${cachedParse.contentHash}`);
    }
    others.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    hash.update(others.join("\n"));
    return hash.digest("hex");
  }

  public static async runAsync(
    projectDir: string,
    options: PipelineOptions = {}
  ): Promise<PipelineResult> {
    ProjectPipeline._compilationRunCount++;
    const cacheGeneration = ProjectPipeline.cacheGeneration;
    const revision = options.projectRevision ?? ProjectPipeline.globalRevision;
    const diagnostics: Diagnostic[] = [];

    const manifestPath = path.join(projectDir, "nova.project.json");
    if (!fs.existsSync(manifestPath)) {
      diagnostics.push({
        id: "diag-no-manifest",
        code: DiagnosticCodes.PROJ_MALFORMED_FORMAT,
        severity: "error",
        impact: "blocking",
        recovery: "needs-user-action",
        origin: "nova-project-pipeline",
        title: "Missing project manifest",
        message: `No 'nova.project.json' found in ${projectDir}`,
        fingerprint: `fp:${DiagnosticCodes.PROJ_MALFORMED_FORMAT}:nova.project.json:missing`,
        projectRevision: revision,
        primary: { uri: "nova.project.json", start: 0, end: 0 },
      });
      return {
        success: false,
        diagnostics,
        scannedFiles: [],
        totalTokens: 0,
      };
    }

    let rawJson: unknown;
    try {
      const manifestRaw = await fs.promises.readFile(manifestPath, "utf-8");
      rawJson = JSON.parse(manifestRaw);
    } catch {
      diagnostics.push({
        id: "diag-json-parse",
        code: DiagnosticCodes.PROJ_MALFORMED_FORMAT,
        severity: "error",
        impact: "blocking",
        recovery: "needs-user-action",
        origin: "nova-project-pipeline",
        title: "Malformed manifest JSON",
        message: "Failed to parse 'nova.project.json' as JSON.",
        fingerprint: `fp:${DiagnosticCodes.PROJ_MALFORMED_FORMAT}:nova.project.json:syntax`,
        projectRevision: revision,
        primary: { uri: "nova.project.json", start: 0, end: 0 },
      });
      return {
        success: false,
        diagnostics,
        scannedFiles: [],
        totalTokens: 0,
      };
    }

    const manifestVal = validateProjectManifest(rawJson, "nova.project.json", revision);
    diagnostics.push(...manifestVal.diagnostics);

    if (!manifestVal.valid || !manifestVal.manifest) {
      return {
        success: false,
        diagnostics,
        scannedFiles: [],
        totalTokens: 0,
      };
    }

    const manifest = manifestVal.manifest;

    const motionVal = validateMotion((rawJson as Record<string, unknown>).motion, "nova.project.json", revision);
    diagnostics.push(...motionVal.diagnostics);
    if (!motionVal.valid) {
      return {
        success: false,
        diagnostics,
        manifest,
        scannedFiles: [],
        totalTokens: 0,
      };
    }
    const projectMotion = motionVal.motion;

    // The API contract: what each endpoint returns. The runtime checks every
    // answer against it, so a backend that changed its shape is reported.
    const contractResult = loadProjectContract(projectDir, manifest.contract, revision);
    diagnostics.push(...contractResult.diagnostics);
    const projectContract = contractResult.contract;
    // The real-time streams: the SSE endpoints whose events invalidate queries.
    const projectRealtime: NovaRealtimeConfig | undefined =
      manifest.realtime && Array.isArray(manifest.realtime.streams) && manifest.realtime.streams.length > 0
        ? { streams: manifest.realtime.streams }
        : undefined;

    const entrySpec = options.entryFile || manifest.entry;
    let entryFile: string;
    try {
      entryFile = assertPathInside(projectDir, entrySpec, "Manifest entry");
    } catch (err) {
      diagnostics.push({
        id: "diag-entry-escapes",
        code: DiagnosticCodes.PROJ_INVALID_CONFIG,
        severity: "error",
        impact: "blocking",
        recovery: "needs-user-action",
        origin: "nova-project-model",
        title: "Manifest entry escapes project root",
        message: String(err),
        fingerprint: `fp:${DiagnosticCodes.PROJ_INVALID_CONFIG}:nova.project.json:entry-escape`,
        projectRevision: revision,
        primary: { uri: "nova.project.json", start: 0, end: 0 },
      });
      return {
        success: false,
        diagnostics,
        manifest,
        scannedFiles: [],
        totalTokens: 0,
      };
    }

    if (!fs.existsSync(entryFile)) {
      diagnostics.push({
        id: "diag-entry-missing",
        code: DiagnosticCodes.PROJ_INVALID_CONFIG,
        severity: "error",
        impact: "blocking",
        recovery: "needs-user-action",
        origin: "nova-project-pipeline",
        title: "Manifest entry file not found",
        message: `Entry file '${manifest.entry}' not found.`,
        fingerprint: `fp:${DiagnosticCodes.PROJ_INVALID_CONFIG}:nova.project.json:entry-missing`,
        projectRevision: revision,
        primary: { uri: "nova.project.json", start: 0, end: 0 },
      });
      return {
        success: false,
        diagnostics,
        manifest,
        scannedFiles: [],
        totalTokens: 0,
      };
    }

    const graph = new ProjectGraph();
    const novaFiles = findNovaFiles(projectDir, projectDir);
    // Avoid appending the resolved entry file twice (its spelling may differ, and case-insensitive
    // filesystems would otherwise treat the same file as two distinct entries).
    if (!novaFiles.some((f) => pathsReferToSameFile(f, entryFile))) {
      novaFiles.push(entryFile);
    }

    let totalTokens = 0;
    let entryComponentName: string | undefined;
    let entryRoot: ElementNode | undefined;
    /** Every `load("...")` of the project, with the file that declares it. */
    const dataSources: { url: string; uri: string }[] = [];

    for (const filePath of novaFiles) {
      // Cooperative yield to Node.js event loop
      await new Promise<void>((res) => setImmediate(res));
      options.cancellationToken?.throwIfCancelled();

      const relPath = path.relative(projectDir, filePath).replace(/\\/g, "/");

      const stat = await fs.promises.stat(filePath);
      if (stat.size > MAX_SOURCE_FILE_BYTES) {
        diagnostics.push({
          id: `diag-oversized-file-${path.basename(filePath)}`,
          code: DiagnosticCodes.PERF_BUDGET_EXCEEDED,
          severity: "error",
          impact: "blocking",
          recovery: "needs-user-action",
          origin: "nova-project-pipeline",
          title: "Source file exceeds budget",
          message: `Source file '${relPath}' (${stat.size} bytes) exceeds maximum allowed size of 5 MB.`,
          fingerprint: `fp:${DiagnosticCodes.PERF_BUDGET_EXCEEDED}:${relPath}:oversized`,
          projectRevision: revision,
          primary: { uri: relPath, start: 0, end: 0 },
        });
        continue;
      }

      const source = await fs.promises.readFile(filePath, "utf-8");
      const contentHash = crypto.createHash("sha256").update(source, "utf-8").digest("hex");

      let cached = ProjectPipeline.parseCache.get(filePath);
      if (!cached || cached.contentHash !== contentHash) {
        // GAP-PERF-02: region-incremental retokenization on the async path too.
        const tokens = cached
          ? incrementalTokenize(cached.source, cached.tokens, source, options.cancellationToken).tokens
          : new Tokenizer(source).tokenize(options.cancellationToken);
        const parser = new Parser(tokens, relPath, 1, revision);
        const parseResult = parser.parse(options.cancellationToken);
        cached = {
          contentHash,
          source,
          tokens,
          parseResult,
        };
        const estBytes = estimateCachedParseBytes(source, tokens, parseResult);
        if (cacheGeneration === ProjectPipeline.cacheGeneration) {
          ProjectPipeline.parseCache.set(filePath, cached, estBytes);
        }
      }

      totalTokens += cached.tokens.length;
      const refreshedDiagnostics = cached.parseResult.diagnostics.map((d) => ({
        ...d,
        projectRevision: revision,
      }));
      diagnostics.push(...refreshedDiagnostics);

      // The data sources of this file: the contract says what they return.
      for (const state of cached.parseResult.state ?? []) {
        if (state.load !== undefined) {
          dataSources.push({ url: state.load, uri: relPath });
        }
      }

      // Accessibility analysis (GAP-LANG-03): non-blocking warnings for a11y gaps
      if (cached.parseResult.root) {
        diagnostics.push(
          ...collectAccessibilityDiagnostics(cached.parseResult.root, relPath, 1, revision)
        );
      }

      if (filePath === entryFile) {
        entryComponentName = cached.parseResult.componentName;
        entryRoot = cached.parseResult.root;
      }

      if (cached.parseResult.root && cached.parseResult.componentName) {
        const regResult = graph.registerComponent(
          relPath,
          cached.parseResult.componentName,
          cached.parseResult.root,
          revision,
          options.cancellationToken
        );
        diagnostics.push(...regResult.diagnostics);
      }
    }

    // EXT-01: declarative plugin components join the graph before validation,
    // so pages can use them exactly like a `.nv` component and every route
    // render (split export, SSR, dev preview) sees them.
    const pluginComponents = discoverPluginComponents(
      projectDir,
      Object.keys(manifest.packages ?? {}),
      revision
    );
    diagnostics.push(...pluginComponents.diagnostics);
    for (const contribution of pluginComponents.components) {
      const registry = createComponentRegistry();
      const registered = registry.register(contribution.spec);
      diagnostics.push(...registered.diagnostics);
      if (registered.success) diagnostics.push(...registry.registerInto(graph));
    }
    const graphValidation = graph.validateGraph(entryComponentName, revision, options.cancellationToken);
    diagnostics.push(...graphValidation.diagnostics);

    // A data source the contract does not cover is not checked at runtime,
    // A plugin-scheme data source must name a package and an operation; the
    // broader contract gap check runs next (F-19).
    diagnostics.push(...collectPluginSourceDiagnostics(dataSources));
    // so the gap is reported (F-19).
    for (const uncovered of collectUncoveredDataSources(projectContract, dataSources)) {
      diagnostics.push({
        id: `diag-uncovered-data-source-${uncovered.uri}-${uncovered.url}`,
        code: DiagnosticCodes.PROJ_UNCOVERED_DATA_SOURCE,
        severity: "warning",
        impact: "advisory",
        recovery: "continue",
        origin: "nova-project-pipeline",
        title: "Data source is not covered by the contract",
        message: `The data source '${uncovered.url}' in '${uncovered.uri}' has no entry in the API contract, so its response is not checked.`,
        fingerprint: `fp:${DiagnosticCodes.PROJ_UNCOVERED_DATA_SOURCE}:${uncovered.uri}:${uncovered.url}`,
        projectRevision: revision,
        primary: { uri: uncovered.uri, start: 0, end: 0 },
      });
    }

    if (projectMotion && graph) {
      const motionNames = new Set(projectMotion.animations.map((a) => a.name));
      diagnostics.push(
        ...collectUnknownAnimationDiagnostics(entryRoot, motionNames, revision, entryFile)
      );
      for (const compName of graph.getComponentNames()) {
        const sym = graph.getComponent(compName);
        if (sym) {
          diagnostics.push(
            ...collectUnknownAnimationDiagnostics(sym.root, motionNames, revision, sym.uri)
          );
        }
      }
    }

    // Referenced local assets that do not exist (PROJ-3002): a typo in an
    // image/video/audio src would otherwise only show up as a broken preview.
    if (entryRoot) {
      diagnostics.push(...collectMissingAssetDiagnostics(projectDir, entryRoot, revision));
      diagnostics.push(
        ...collectUnknownComponentDiagnostics(
          entryRoot,
          new Set(graph ? graph.getComponentNames() : []),
          revision
        )
      );
    }

    const hasErrors = diagnostics.some((d) => d.severity === "error");
    if (hasErrors || !entryRoot) {
      return {
        success: false,
        manifest,
        graph,
        diagnostics,
        scannedFiles: novaFiles,
        totalTokens,
        entryRoot,
      };
    }

    let entryState: Record<string, string | number | boolean> | undefined;
    let entryLoads: Record<string, string> = {};
    if (entryFile && ProjectPipeline.parseCache.has(entryFile)) {
      const entryCached = ProjectPipeline.parseCache.get(entryFile);
      if (entryCached?.parseResult.state && entryCached.parseResult.state.length > 0) {
        const built = initialStateOf(entryCached.parseResult.state);
        entryState = built.state as Record<string, string | number | boolean>;
        entryLoads = built.loads;
      }
    }

    const compiler = new WebCompiler();
    const effectiveTheme = options.theme || manifest.settings?.theme || "dark";
    const effectiveTokens = options.themeTokens || manifest.settings?.themeTokens;
    const effectivePreset = options.themePreset || manifest.settings?.themePreset;
    const effectiveFonts = options.fonts || manifest.settings?.fonts;
    const effectiveScripts = options.scripts || manifest.settings?.scripts;
    const effectiveReplay =
      options.replay ??
      (manifest.settings as { replay?: { enabled?: boolean; maxEvents?: number } })?.replay;
    // A route can name a layout component: the route's content goes into the
    // layout's default slot, so the chrome is written once.
    let treeToRender = entryRoot;
    if (options.layout && graph) {
      const layoutDefinition = graph.getComponent(options.layout);
      if (layoutDefinition) {
        treeToRender = fillSlots(layoutDefinition.root, { default: [entryRoot] });
      }
    }
    const hasRoutes =
      !!manifest.routes && typeof manifest.routes === "object" && Object.keys(manifest.routes).length > 0;
    const html = await compiler.compileToHtmlAsync(treeToRender, {
      title: manifest.name,
      enableLiveReload: options.enableLiveReload,
      enableStudioBridge: options.enableStudioBridge,
      // The routing lives in the reactivity script, so it has to be emitted
      // whenever the project has routes.
      enableReactivity:
        entryState !== undefined || options.enableReactivity || hasRoutes || treeHasRuntimeActions(treeToRender),
      state: entryState,
      loads: entryLoads,
      theme: effectiveTheme,
      themePreset: effectivePreset,
      themeTokens: effectiveTokens,
      fonts: effectiveFonts,
      scripts: effectiveScripts,
      replay: effectiveReplay,
      stores: manifest.stores,
      contract: projectContract,
      realtime: projectRealtime,
      customCss: options.customCss,
      port: options.port,
      componentResolver: (name) => graph.getComponent(name)?.root,
      cancellationToken: options.cancellationToken,
      fragmentCache: ProjectPipeline.renderFragmentCache,
      renderStats: ProjectPipeline.renderCacheStats,
      motion: projectMotion,
    });

    // The routes: every route's markup is emitted as a template, so the
    // runtime can switch the route **without a reload** - the query cache
    // (and with it the fetched data) survives the navigation. A split build
    // (F-07) writes each route as its own file instead.
    let shellEmitted = false;
    let htmlWithRoutes = html;
    const routeFragments: Record<string, string> = {};
    const renderInputs: Record<string, { key: string; html: string; reused: boolean }> = {};
    if (manifest.routes && typeof manifest.routes === "object" && graph) {
      const templates: string[] = [];
      const routeInfos: Record<
        string,
        { src?: string; loads: Record<string, string>; state: Record<string, unknown> }
      > = {};
      const usedSlugs = new Set<string>();
      // Sibling route files are excluded from every route's fingerprint: they
      // are that route's own key, not this route's render inputs.
      const siblingRoutes = new Set<string>();
      for (const file of Object.values(manifest.routes)) {
        if (typeof file === "string" && file.length > 0) siblingRoutes.add(path.resolve(projectDir, file));
      }
      const pluginFingerprint = discoverPluginComponents(
        projectDir,
        Object.keys(manifest.packages ?? {}),
        revision
      ).fingerprint;
      // F-11 v4 (out-of-order streaming): the synchronous half of every route
      // - resolution, state, cache key - runs before any fragment renders,
      // so the shell can leave the build first.
      const plans: Array<{
        route: string;
        root: ElementNode;
        state: Record<string, unknown>;
        loads: Record<string, string>;
        key: string;
        reusable: boolean;
      }> = [];
      for (const [route, file] of Object.entries(manifest.routes)) {
        if (typeof file !== "string" || file.length === 0) continue;
        const componentName = path.basename(file).replace(/\.nv$/i, "");
        const routeRoot = graph.getComponent(componentName)?.root;
        if (!routeRoot) continue;
        const routeAbs = path.resolve(projectDir, file);
        const routeState = ProjectPipeline.parseCache.get(routeAbs)?.parseResult.state;
        const built = initialStateOf(routeState);
        // F-10 v3: the fragment is keyed by its real render inputs - the
        // route file's content, all other parsed sources (shared components)
        // and the HTML-shaping flags. An unchanged key reuses the previous
        // fragment without a render.
        const routeKey = ProjectPipeline.routeFragmentInputKey(
          projectDir,
          routeAbs,
          options.enableStudioBridge === true,
          siblingRoutes,
          pluginFingerprint
        );
        const previous = options.previousRouteFragments?.[route];
        const reusable =
          previous !== undefined &&
          previous.key === routeKey &&
          typeof previous.html === "string" &&
          previous.html.length > 0;
        routeInfos[route] = { loads: built.loads, state: built.state };
        plans.push({ route, root: routeRoot, state: built.state, loads: built.loads, key: routeKey, reusable });
      }

      const renderFragment = async (plan: (typeof plans)[number]): Promise<string> => {
        if (plan.reusable) {
          const cached = options.previousRouteFragments?.[plan.route]?.html ?? "";
          renderInputs[plan.route] = { key: plan.key, html: cached, reused: true };
          return cached;
        }
        const routeHtml = await compiler.renderNodeAsync(
          plan.root,
          (name: string) => graph.getComponent(name)?.root,
          0,
          options.cancellationToken,
          { visited: 0 },
          options.enableStudioBridge === true,
          plan.state as Record<string, string | number | boolean>,
          undefined
        );
        renderInputs[plan.route] = { key: plan.key, html: routeHtml, reused: false };
        return routeHtml;
      };

      const stream = options.streamRoutes;
      if (stream) {
        // The shell carries the route registry but no inline templates; each
        // fragment is then pushed as its render finishes - completion order,
        // not route order. The caller (streamSsrResponse) serialises the
        // shell with the page's island bundles before the fragments flow.
        const script =
          Object.keys(routeInfos).length > 0
            ? `<script>window.__nova_routes=${safeJsonForScript(routeInfos)};</script>`
            : "";
        const shell = script
          ? html.includes("</body>")
            ? html.replace("</body>", `${script}\n</body>`)
            : html + script
          : html;
        await stream.onShell(shell);
        shellEmitted = true;
        await Promise.all(
          plans.map(async (plan) => {
            const routeHtml = await renderFragment(plan);
            await stream.onFragment(plan.route, routeHtml, { loads: plan.loads, state: plan.state });
          })
        );
        // The shell was handed to the caller's hook; the returned html keeps
        // the un-routed page so non-streaming callers stay unaffected.
        htmlWithRoutes = html;
      } else {
        for (const plan of plans) {
          const routeHtml = await renderFragment(plan);
          if (options.splitRoutes === true) {
            const fragmentPath = routeFragmentPath(plan.route, routeHtml, usedSlugs);
            routeFragments[fragmentPath] = routeHtml;
            routeInfos[plan.route] = { src: fragmentPath, loads: plan.loads, state: plan.state };
          } else {
            templates.push(`<template data-nova-route="${escapeHtml(plan.route)}">${routeHtml}</template>`);
          }
        }
        if (Object.keys(routeInfos).length > 0) {
          const script = `<script>window.__nova_routes=${safeJsonForScript(routeInfos)};</script>`;
          htmlWithRoutes = html.includes("</body>")
            ? html.replace("</body>", `${templates.join("")}\n${script}\n</body>`)
            : html + templates.join("") + script;
        }
      }
    }

    // F-11 v4: a project without routes still gets its shell handed to the
    // streaming hook, so streamSsrResponse emits exactly one chunk.
    if (options.streamRoutes && !shellEmitted) {
      await options.streamRoutes.onShell(htmlWithRoutes);
      htmlWithRoutes = html;
    }

    return {
      success: true,
      html: htmlWithRoutes,
      manifest,
      graph,
      diagnostics,
      scannedFiles: novaFiles,
      totalTokens,
      entryRoot,
      entryState,
      routeFragments,
      routeFragmentInputs: renderInputs,
    };
  }

  public static async executeAsync(
    projectDir: string,
    options: PipelineOptions = {}
  ): Promise<PipelineResult> {
    const normDir = options.entryFile ? `${path.resolve(projectDir)}::${options.entryFile}` : path.resolve(projectDir);
    const revision = options.projectRevision ?? ProjectPipeline.getNextRevision();
    const generation = ProjectPipeline.cacheGeneration;

    // A newer request invalidates an older active compile only within the same cache generation.
    const active = ProjectPipeline.activeJobs.get(normDir);
    if (active && active.generation === generation && revision > active.revision) {
      active.cts.cancel();
    }

    const cts = new CancellationTokenSource();

    return new Promise<PipelineResult>((resolve, reject) => {
      let settled = false;
      let unsubscribeExternalCancellation: () => void = () => {};
      let ownsScheduledJob = false;

      const resolver: PendingResolver = {
        revision,
        generation,
        resolve: (result) => {
          if (settled) return;
          settled = true;
          unsubscribeExternalCancellation();
          resolve(result);
        },
        reject: (error) => {
          if (settled) return;
          settled = true;
          unsubscribeExternalCancellation();
          reject(error);
        },
      };

      const list = ProjectPipeline.pendingResolvers.get(normDir) || [];
      list.push(resolver);
      ProjectPipeline.setPendingResolverList(normDir, list);

      if (options.cancellationToken) {
        unsubscribeExternalCancellation = options.cancellationToken.onCancelled(() => {
          ProjectPipeline.removePendingResolver(normDir, resolver);
          resolver.resolve(ProjectPipeline.makeCancelledResult(
            normDir,
            revision,
            `Compilation request for revision ${revision} was cancelled by its caller.`,
          ));

          // A caller that owns the queued job may cancel that work only when no other callers
          // (including older callers coalesced onto this revision) still need its result.
          if (ownsScheduledJob) {
            const stillNeeded = (ProjectPipeline.pendingResolvers.get(normDir) || []).some(
              (item) => item.generation === generation && item.revision <= revision,
            );
            if (!stillNeeded) cts.cancel();
          }
        });
      }

      // onCancelled() fires synchronously for a token that was already cancelled.
      if (cts.token.isCancelled || settled) return;

      const scheduled = ProjectPipeline.queue.submit(normDir, revision, async () => {
        ProjectPipeline.activeJobs.set(normDir, { revision, cts, generation });
        try {
          if (generation !== ProjectPipeline.cacheGeneration) return;

          if (cts.token.isCancelled) {
            const cancelled = ProjectPipeline.makeCancelledResult(
              normDir,
              revision,
              `Compilation for revision ${revision} was cancelled.`,
            );
            const currentList = ProjectPipeline.pendingResolvers.get(normDir) || [];
            const remaining: PendingResolver[] = [];
            for (const item of currentList) {
              if (item.generation === generation && item.revision <= revision) item.resolve(cancelled);
              else remaining.push(item);
            }
            ProjectPipeline.setPendingResolverList(normDir, remaining);
            return;
          }

          const result = await ProjectPipeline.runAsync(path.resolve(projectDir), {
            ...options,
            projectRevision: revision,
            cancellationToken: cts.token,
          });

          // Cancellation may arrive while synchronous rendering is finishing; do not publish
          // its output as a successful result after the request has been invalidated.
          if (generation !== ProjectPipeline.cacheGeneration) return;
          if (cts.token.isCancelled) {
            const cancelled = ProjectPipeline.makeCancelledResult(
              normDir,
              revision,
              `Compilation for revision ${revision} was cancelled.`,
            );
            const currentList = ProjectPipeline.pendingResolvers.get(normDir) || [];
            const remaining: PendingResolver[] = [];
            for (const item of currentList) {
              if (item.generation === generation && item.revision <= revision) item.resolve(cancelled);
              else remaining.push(item);
            }
            ProjectPipeline.setPendingResolverList(normDir, remaining);
            return;
          }

          ProjectPipeline.cacheCompletedResult(normDir, revision, result, generation);

          const currentList = ProjectPipeline.pendingResolvers.get(normDir) || [];
          const remaining: PendingResolver[] = [];
          for (const item of currentList) {
            if (item.generation === generation && item.revision <= revision) item.resolve(result);
            else if (item.generation !== generation) {
              item.resolve(ProjectPipeline.makeCancelledResult(
                normDir,
                item.revision,
                "Compilation was cancelled because the pipeline cache was reset.",
              ));
            } else remaining.push(item);
          }
          ProjectPipeline.setPendingResolverList(normDir, remaining);
        } catch (err) {
          if (generation !== ProjectPipeline.cacheGeneration) return;

          const currentList = ProjectPipeline.pendingResolvers.get(normDir) || [];
          const remaining: PendingResolver[] = [];
          for (const item of currentList) {
            if (item.generation === generation && item.revision <= revision) {
              if (cts.token.isCancelled) {
                item.resolve(ProjectPipeline.makeCancelledResult(
                  normDir,
                  item.revision,
                  `Compilation for revision ${revision} was cancelled.`,
                ));
              } else {
                item.reject(err);
              }
            } else remaining.push(item);
          }
          ProjectPipeline.setPendingResolverList(normDir, remaining);
        } finally {
          const curr = ProjectPipeline.activeJobs.get(normDir);
          if (curr?.cts === cts) ProjectPipeline.activeJobs.delete(normDir);
        }
      });

      ownsScheduledJob = scheduled;
      if (!scheduled) {
        // A rejection is covered only by an in-flight/pending request from the same generation.
        // An active job from before clearCache() must not satisfy new callers with stale output.
        const pendingRevision = ProjectPipeline.queue.getPendingRevision(normDir);
        const activeJob = ProjectPipeline.activeJobs.get(normDir);
        const inFlightEqualOrNewer =
          (activeJob !== undefined && activeJob.generation === generation && activeJob.revision >= revision) ||
          (pendingRevision !== undefined && pendingRevision >= revision);

        if (!inFlightEqualOrNewer) {
          ProjectPipeline.removePendingResolver(normDir, resolver);
          resolver.resolve({
            success: false,
            diagnostics: [
              {
                id: `diag-superseded-${revision}`,
                code: DiagnosticCodes.PERF_BUDGET_EXCEEDED,
                severity: "warning",
                impact: "advisory",
                recovery: "retryable",
                origin: "nova-project-pipeline",
                title: "Compilation superseded",
                message: `Compilation request for revision ${revision} was superseded or rejected by queue limits before it could run.`,
                fingerprint: `fp:superseded:${normDir}:${revision}:${generation}`,
                projectRevision: revision,
              },
            ],
            scannedFiles: [],
            totalTokens: 0,
          });
        }
      }
    });
  }

  public static check(projectDir: string, options: PipelineOptions = {}): PipelineResult {
    return ProjectPipeline.runSync(projectDir, options);
  }

  public static async checkAsync(
    projectDir: string,
    options: PipelineOptions = {}
  ): Promise<PipelineResult> {
    return ProjectPipeline.runAsync(projectDir, options);
  }

  /**
   * Compile the project into `outDir/index.html`.
   *
   * Without options this is the plain build. With `minify` and/or
   * `optimizeAssets` it becomes a production build and is handed to the export
   * path, which owns the asset ladder and the minifier.
   */
  public static build(
    projectDir: string,
    outDir = "dist",
    options: BuildOptions = {}
  ): PipelineResult {
    if (options.minify || options.optimizeAssets || options.split) {
      return ProjectPipeline.export(projectDir, outDir, options);
    }

    const result = ProjectPipeline.runSync(projectDir, options);
    if (!result.success || !result.html) {
      return result;
    }

    const targetOut = assertPathInside(projectDir, outDir, "Output directory");
    if (!fs.existsSync(targetOut)) {
      fs.mkdirSync(targetOut, { recursive: true });
    }

    const htmlPath = path.join(targetOut, "index.html");
    const tmpPath = `${htmlPath}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
    let renameSuccess = false;
    try {
      fs.writeFileSync(tmpPath, result.html, "utf-8");
      fs.renameSync(tmpPath, htmlPath);
      renameSuccess = true;
    } finally {
      if (!renameSuccess && fs.existsSync(tmpPath)) {
        try {
          fs.unlinkSync(tmpPath);
        } catch {}
      }
    }

    // The manifest of what was emitted (F-08), even for a plain build.
    writeBuildManifest(targetOut);
    return result;
  }

  /**
   * The asynchronous counterpart of {@link ProjectPipeline.build}. The asset
   * ladder runs in the image worker, so an optimized build is only available
   * here.
   */
  public static async buildAsync(
    projectDir: string,
    outDir = "dist",
    options: BuildOptions = {}
  ): Promise<PipelineResult> {
    if (options.minify || options.optimizeAssets || options.split) {
      return ProjectPipeline.exportAsync(projectDir, outDir, options);
    }

    const result = await ProjectPipeline.runAsync(projectDir, options);
    if (!result.success || !result.html) {
      return result;
    }

    const targetOut = assertPathInside(projectDir, outDir, "Output directory");
    if (!fs.existsSync(targetOut)) {
      await fs.promises.mkdir(targetOut, { recursive: true });
    }

    const htmlPath = path.join(targetOut, "index.html");
    const tmpPath = `${htmlPath}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
    let renameSuccess = false;
    try {
      await fs.promises.writeFile(tmpPath, result.html, "utf-8");
      await fs.promises.rename(tmpPath, htmlPath);
      renameSuccess = true;
    } finally {
      if (!renameSuccess && fs.existsSync(tmpPath)) {
        try {
          await fs.promises.unlink(tmpPath);
        } catch {}
      }
    }

    // The manifest of what was emitted (F-08), even for a plain build.
    writeBuildManifest(targetOut);
    return result;
  }

  /**
   * Export the project as a production build.
   *
   * The synchronous variant content-hashes the assets but cannot generate the
   * responsive image ladder, because the image engine runs in a worker. Use
   * {@link ProjectPipeline.exportAsync} for the full optimized output.
   */
  public static export(
    projectDir: string,
    outDir = "dist",
    options: {
      minify?: boolean;
      optimizeAssets?: boolean;
      split?: boolean;
      cancellationToken?: CancellationToken;
    } = {}
  ): PipelineResult {
    const result = ProjectPipeline.runSync(projectDir, {
      cancellationToken: options.cancellationToken,
      splitRoutes: options.split === true,
    });
    if (!result.success || !result.html) {
      return result;
    }

    const targetOut = assertPathInside(projectDir, outDir, "Output directory");
    if (!fs.existsSync(targetOut)) {
      fs.mkdirSync(targetOut, { recursive: true });
    }
    // F-08: what the previous build managed, so files this one no longer
    // emits (old hashed fragments/chunks) can be pruned afterwards.
    const previousManifest = readBuildManifest(targetOut);
    const emitted = new Set<string>(["index.html"]);

    let finalHtml = result.html;
    const buildWarnings: string[] = [];
    const split = options.split === true;
    const fragments: Record<string, string> = {};
    if (split) {
      for (const [rel, fragmentHtml] of Object.entries(result.routeFragments ?? {})) {
        fragments[rel] = rewriteFragmentAssetSources(fragmentHtml, projectDir, {
          optimizeAssets: options.optimizeAssets === true,
          warnings: buildWarnings,
        });
      }
    }

    // Asset optimization & content-hashing
    if (options.optimizeAssets) {
      const assetsOut = path.join(targetOut, "assets");
      const srcMatches = Array.from(finalHtml.matchAll(/\ssrc="([^"]+)"/g));
      for (const m of srcMatches) {
        const srcUrl = m[1];
        if (
          !srcUrl.startsWith("http://") &&
          !srcUrl.startsWith("https://") &&
          !srcUrl.startsWith("//") &&
          !srcUrl.startsWith("data:")
        ) {
          let localAsset: string;
          try {
            localAsset = assertPathInside(projectDir, srcUrl.startsWith("/") ? `.${srcUrl}` : srcUrl, "Asset source");
          } catch {
            continue;
          }
          if (fs.existsSync(localAsset) && fs.statSync(localAsset).isFile()) {
            if (!fs.existsSync(assetsOut)) {
              fs.mkdirSync(assetsOut, { recursive: true });
            }
            const buf = fs.readFileSync(localAsset);
            const hash8 = crypto.createHash("sha256").update(buf).digest("hex").slice(0, 8);
            const ext = path.extname(localAsset);
            const baseName = path.basename(localAsset, ext);
            const hashedFileName = `${baseName}.${hash8}${ext}`;
            const targetAssetPath = path.join(assetsOut, hashedFileName);
            fs.writeFileSync(targetAssetPath, buf);
            emitted.add(`assets/${hashedFileName}`);
            const newSrc = `assets/${hashedFileName}`;
            finalHtml = finalHtml.split(m[0]).join(` src="${newSrc}"`);
          }
        }
      }
    }

    // The runtime becomes a chunk of its own, and the routes become files (F-07).
    if (split) {
      const extracted = extractRuntimeChunk(finalHtml);
      if (extracted !== null) {
        let js = extracted.js;
        if (options.minify) {
          // The same treatment an inline script gets from the minifier.
          js = stripJsComments(js).replace(/\s+/g, " ").trim();
        }
        const hash8 = crypto.createHash("sha256").update(js).digest("hex").slice(0, 8);
        const chunkName = `nova.${hash8}.js`;
        fs.writeFileSync(path.join(targetOut, chunkName), js, "utf-8");
        emitted.add(chunkName);
        finalHtml = extracted.html.split("\u0000NOVA_RUNTIME_CHUNK\u0000").join(chunkName);
      }
      for (const [rel, content] of Object.entries(fragments)) {
        const fragmentOut = path.join(targetOut, rel);
        fs.mkdirSync(path.dirname(fragmentOut), { recursive: true });
        fs.writeFileSync(fragmentOut, options.minify ? minifyHtml(content) : content, "utf-8");
        emitted.add(rel);
      }
    }

    // HTML Minification
    if (options.minify) {
      finalHtml = minifyHtml(finalHtml);
    }

    const htmlPath = path.join(targetOut, "index.html");
    const tmpPath = `${htmlPath}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
    let renameSuccess = false;
    try {
      fs.writeFileSync(tmpPath, finalHtml, "utf-8");
      fs.renameSync(tmpPath, htmlPath);
      renameSuccess = true;
    } finally {
      if (!renameSuccess && fs.existsSync(tmpPath)) {
        try {
          fs.unlinkSync(tmpPath);
        } catch {}
      }
    }

    // F-08: drop what the previous build generated and this one did not,
    // then manifest what the artifact now contains.
    const pruned = pruneStaleBuildFiles(targetOut, previousManifest, emitted);
    if (pruned.length > 0) {
      buildWarnings.push(`Removed ${pruned.length} stale file(s) from '${outDir}' (previous build's hashed output).`);
    }
    writeBuildManifest(targetOut);

    return {
      ...result,
      html: finalHtml,
      routeFragments: split ? fragments : result.routeFragments,
      warnings: [...(result.warnings ?? []), ...buildWarnings],
    };
  }

  public static async exportAsync(
    projectDir: string,
    outDir = "dist",
    options: {
      minify?: boolean;
      optimizeAssets?: boolean;
      split?: boolean;
      incremental?: boolean;
      cancellationToken?: CancellationToken;
    } = {}
  ): Promise<PipelineResult> {
    const targetOut = assertPathInside(projectDir, outDir, "Output directory");
    // F-08: the previous build's manifest, captured before a replay or a
    // rebuild writes anything, so stale hashed files can be pruned after.
    const previousManifest = readBuildManifest(targetOut);
    const emitted = new Set<string>(["index.html"]);

    // F-10: when the sources have not changed since the last export, the
    // cached artifact is replayed and nothing is recompiled. A cache hit is
    // reported so `nova export --incremental` can tell the difference.
    // F-10 v3: on a miss, the previous record's per-route fragment inputs
    // ride into the compile so unchanged routes skip their render.
    const incremental = options.incremental === true;
    const isrPayload = incremental ? readIsrCacheMeta(projectDir) : undefined;
    if (incremental) {
      const key = exportIsrKey(projectDir);
      if (isrPayload && isrPayload.key === key) {
        try {
          if (!fs.existsSync(targetOut)) {
            await fs.promises.mkdir(targetOut, { recursive: true });
          }
          const count = await replayIsrCache(projectDir, isrPayload, targetOut);
          if (count > 0) {
            // A replay can land over a newer build's output; prune what the
            // replayed artifact does not contain (F-08).
            const pruned = pruneStaleBuildFiles(targetOut, previousManifest, isrPayload.files);
            writeBuildManifest(targetOut);
            const warning = `ISR cache hit: ${count} file(s) reused without a rebuild.`;
            return {
              success: true,
              html: fs.readFileSync(path.join(targetOut, "index.html"), "utf-8"),
              diagnostics: [],
              scannedFiles: [],
              totalTokens: 0,
              cached: true,
              warnings:
                pruned.length > 0
                  ? [warning, `Removed ${pruned.length} stale file(s) from '${outDir}'.`]
                  : [warning],
            };
          }
        } catch {
          // A broken cache record falls through to a normal rebuild.
        }
      }
    }

    const result = await ProjectPipeline.runAsync(projectDir, {
      cancellationToken: options.cancellationToken,
      splitRoutes: options.split === true,
      previousRouteFragments: isrPayload && isrPayload.fragmentsFile ? readIsrFragments(projectDir, isrPayload) : undefined,
    });
    if (!result.success || !result.html) {
      return result;
    }

    if (!fs.existsSync(targetOut)) {
      await fs.promises.mkdir(targetOut, { recursive: true });
    }

    let finalHtml = result.html;
    // Non-fatal problems, reported to the caller so a silently skipped asset
    // ladder never looks like a successful optimization.
    const buildWarnings: string[] = [];

    // F-82 islands / F-84 stylesheets / F-54 models: bundle the entries at
    // export time and ship the JS/CSS files with the artifact (no bundler at
    // runtime).
    if (
      finalHtml.indexOf("data-nova-widget-src") >= 0 ||
      finalHtml.indexOf("data-nova-css-src") >= 0 ||
      finalHtml.indexOf("data-nova-model-src") >= 0 ||
      finalHtml.indexOf("data-nova-scene-props") >= 0
    ) {
      try {
        const islandBundler = new Bundler({ maxConcurrentJobs: 2 });
        finalHtml = await rewriteIslandEntries(finalHtml, projectDir, async (entryAbs) => {
          const output = await islandBundler.bundle({
            kind: "bundle.entry",
            entry: entryAbs,
            params: { format: "esm", minify: true },
          });
          const baseName = path.basename(entryAbs).replace(/\.[^.]+$/, "");
          const suffix = path.extname(entryAbs).toLowerCase() === ".css" ? ".css" : ".js";
          const fileName = `${baseName}-${output.hash.slice(0, 12)}${suffix}`;
          await fs.promises.mkdir(path.join(targetOut, "assets", "bundles"), { recursive: true });
          await fs.promises.writeFile(
            path.join(targetOut, "assets", "bundles", fileName),
            output.bytes
          );
          emitted.add(`assets/bundles/${fileName}`);
          return { fileName, bytes: output.bytes };
        });
        // F-54: bundle the shipped model viewer the same way. Its entry is
        // written into the project's .nova/islands dir so the project's own
        // three install resolves.
        if (finalHtml.indexOf("data-nova-model-src") >= 0) {
          const shipped = shippedModelViewerEntry(projectDir);
          const output = await islandBundler.bundle({
            kind: "bundle.entry",
            entry: shipped,
            params: { format: "esm", minify: true },
          });
          const viewerFile = `nova-model-viewer-${output.hash.slice(0, 12)}.js`;
          await fs.promises.mkdir(path.join(targetOut, "assets", "bundles"), { recursive: true });
          await fs.promises.writeFile(
            path.join(targetOut, "assets", "bundles", viewerFile),
            output.bytes
          );
          emitted.add(`assets/bundles/${viewerFile}`);
          finalHtml = rewriteModelViewers(finalHtml, viewerFile);
        }
        // F-55: bundle the shipped scene viewer the same way.
        if (finalHtml.indexOf("data-nova-scene-props") >= 0) {
          const sceneEntry = shippedSceneViewerEntry(projectDir);
          const output = await islandBundler.bundle({
            kind: "bundle.entry",
            entry: sceneEntry,
            params: { format: "esm", minify: true },
          });
          const sceneViewerFile = `nova-scene-viewer-${output.hash.slice(0, 12)}.js`;
          await fs.promises.mkdir(path.join(targetOut, "assets", "bundles"), { recursive: true });
          await fs.promises.writeFile(
            path.join(targetOut, "assets", "bundles", sceneViewerFile),
            output.bytes
          );
          emitted.add(`assets/bundles/${sceneViewerFile}`);
          finalHtml = rewriteScenes(finalHtml, sceneViewerFile);
        }
      } catch (err) {
        buildWarnings.push(
          `Island bundling skipped: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }

    const split = options.split === true;
    const fragments: Record<string, string> = {};
    if (split) {
      for (const [rel, fragmentHtml] of Object.entries(result.routeFragments ?? {})) {
        fragments[rel] = rewriteFragmentAssetSources(fragmentHtml, projectDir, {
          optimizeAssets: options.optimizeAssets === true,
          warnings: buildWarnings,
        });
      }
    }

    if (options.optimizeAssets) {
      const assetsOut = path.join(targetOut, "assets");
      // Images become a responsive <picture> (AVIF/WebP/JPEG ladder with
      // hash-addressed files + an LQIP placeholder); everything else is copied
      // with a content hash.
      const imgTags = Array.from(finalHtml.matchAll(/<img\b[^>]*\ssrc="([^"]+)"[^>]*>/g));
      const handledImages = new Set<string>();
      for (const m of imgTags) {
        const srcUrl = m[1];
        if (
          handledImages.has(srcUrl) ||
          srcUrl.startsWith("http://") ||
          srcUrl.startsWith("https://") ||
          srcUrl.startsWith("//") ||
          srcUrl.startsWith("data:")
        ) {
          continue;
        }
        let localAsset: string;
        try {
          localAsset = assertPathInside(projectDir, srcUrl.startsWith("/") ? `.${srcUrl}` : srcUrl, "Asset source");
        } catch {
          continue;
        }
        if (!fs.existsSync(localAsset) || !(await fs.promises.stat(localAsset)).isFile()) continue;
        const ext = path.extname(localAsset).toLowerCase();
        if (ext !== ".png" && ext !== ".jpg" && ext !== ".jpeg" && ext !== ".webp") continue;
        handledImages.add(srcUrl);
        try {
          const ladder = await generateImageLadder({
            projectDir,
            sourcePath: path.relative(projectDir, localAsset).split(path.sep).join("/"),
            outputDir: targetOut,
            subdir: "images",
          });
          for (const variant of ladder.variants) emitted.add(variant.path);
          const picture = ladder.pictureHtml.replace(/\s*\n\s*/g, " ").replace(/\s+/g, " ").trim();
          const withPlaceholder = ladder.lqip
            ? picture.replace(
                /<img /,
                `<img style="background-image:url(${ladder.lqip});background-size:cover;background-color:${ladder.dominantColor ?? "transparent"}" `
              )
            : picture;
          finalHtml = finalHtml.split(m[0]).join(withPlaceholder);
        } catch (err) {
          // Fall through: the plain copy below handles the asset. The reason is
          // reported so the caller can tell the user the ladder was skipped.
          buildWarnings.push(
            `Image ladder skipped for '${srcUrl}': ${err instanceof Error ? err.message : String(err)}`
          );
        }
      }
      const srcMatches = Array.from(finalHtml.matchAll(/\ssrc="([^"]+)"/g));
      for (const m of srcMatches) {
        const srcUrl = m[1];
        if (
          !srcUrl.startsWith("http://") &&
          !srcUrl.startsWith("https://") &&
          !srcUrl.startsWith("//") &&
          !srcUrl.startsWith("data:")
        ) {
          let localAsset: string;
          try {
            localAsset = assertPathInside(projectDir, srcUrl.startsWith("/") ? `.${srcUrl}` : srcUrl, "Asset source");
          } catch {
            continue;
          }
          if (fs.existsSync(localAsset) && (await fs.promises.stat(localAsset)).isFile()) {
            if (!fs.existsSync(assetsOut)) {
              await fs.promises.mkdir(assetsOut, { recursive: true });
            }
            const buf = await fs.promises.readFile(localAsset);
            const hash8 = crypto.createHash("sha256").update(buf).digest("hex").slice(0, 8);
            const ext = path.extname(localAsset);
            const baseName = path.basename(localAsset, ext);
            const hashedFileName = `${baseName}.${hash8}${ext}`;
            const targetAssetPath = path.join(assetsOut, hashedFileName);
            await fs.promises.writeFile(targetAssetPath, buf);
            emitted.add(`assets/${hashedFileName}`);
            const newSrc = `assets/${hashedFileName}`;
            finalHtml = finalHtml.split(m[0]).join(` src="${newSrc}"`);
          }
        }
      }
    }

    // The runtime becomes a chunk of its own, and the routes become files (F-07).
    if (split) {
      const extracted = extractRuntimeChunk(finalHtml);
      if (extracted !== null) {
        let js = extracted.js;
        if (options.minify) {
          // The same treatment an inline script gets from the minifier.
          js = stripJsComments(js).replace(/\s+/g, " ").trim();
        }
        const hash8 = crypto.createHash("sha256").update(js).digest("hex").slice(0, 8);
        const chunkName = `nova.${hash8}.js`;
        await fs.promises.writeFile(path.join(targetOut, chunkName), js, "utf-8");
        emitted.add(chunkName);
        finalHtml = extracted.html.split("\u0000NOVA_RUNTIME_CHUNK\u0000").join(chunkName);
      }
      for (const [rel, content] of Object.entries(fragments)) {
        const fragmentOut = path.join(targetOut, rel);
        await fs.promises.mkdir(path.dirname(fragmentOut), { recursive: true });
        await fs.promises.writeFile(fragmentOut, options.minify ? minifyHtml(content) : content, "utf-8");
        emitted.add(rel);
      }
    }

    if (options.minify) {
      finalHtml = minifyHtml(finalHtml);
    }

    const htmlPath = path.join(targetOut, "index.html");
    const tmpPath = `${htmlPath}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
    let renameSuccess = false;
    try {
      await fs.promises.writeFile(tmpPath, finalHtml, "utf-8");
      await fs.promises.rename(tmpPath, htmlPath);
      renameSuccess = true;
    } finally {
      if (!renameSuccess && fs.existsSync(tmpPath)) {
        try {
          await fs.promises.unlink(tmpPath);
        } catch {}
      }
    }

    // F-08: drop what the previous build generated and this one did not,
    // then manifest what the artifact now contains.
    const pruned = pruneStaleBuildFiles(targetOut, previousManifest, emitted);
    if (pruned.length > 0) {
      buildWarnings.push(`Removed ${pruned.length} stale file(s) from '${outDir}' (previous build's hashed output).`);
    }
    writeBuildManifest(targetOut);

    // The fresh artifact becomes the ISR cache with the current source key,
    // so the next `--incremental` export (or an on-demand revalidation) can
    // replay it without compiling.
    if (options.incremental === true) {
      try {
        await primeIsrCache(projectDir, targetOut, {
          key: exportIsrKey(projectDir),
          split,
          fragments: result.routeFragmentInputs,
        });
      } catch {
        // Priming is best-effort: a full rebuild is always correct.
      }
    }

    return {
      ...result,
      html: finalHtml,
      routeFragments: split ? fragments : result.routeFragments,
      warnings: [...(result.warnings ?? []), ...buildWarnings],
    };
  }
}

/**
 * Serializes a value for safe inline embedding inside a <script> element.
 * JSON.stringify alone does not escape `</script>`, `<!--`, or the Unicode line
 * separators, which allows script-context breakout (XSS) from user state values.
 */
export function safeJsonForScript(value: unknown): string {
  return JSON.stringify(value ?? {})
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

/**
 * Removes JS line/block comments from an inline script body while preserving string, template,
 * string, and regex-literal contents, so that later whitespace collapsing cannot let a `//`
 * comment swallow following code.
 */
function stripJsComments(code: string): string {
  let out = "";
  let i = 0;
  const n = code.length;
  let state: "code" | "single" | "double" | "template" | "line" | "block" | "regex" | "regexClass" = "code";
  // Last significant (non-whitespace) character emitted in code state, used to decide whether a
  // '/' starts a regex literal (safe to preserve) or is a division operator.
  let lastSig = "";
  // The identifier immediately preceding the current position, used to detect regex-preceding
  // keywords (return, typeof, ...) where a leading '/' is a regex, not division.
  let wordBuf = "";
  const regexMayStart = "(,=:[!&|?{};+-*%^~<>";
  const regexAfterKeyword = new Set([
    "return", "typeof", "instanceof", "in", "of", "new", "delete", "void",
    "throw", "do", "else", "yield", "await", "case",
  ]);
  const isIdentChar = (ch: string) => ch >= "a" && ch <= "z" || ch >= "A" && ch <= "Z" || ch >= "0" && ch <= "9" || ch === "_" || ch === "$";
  while (i < n) {
    const c = code[i];
    const next = code[i + 1];
    if (state === "code") {
      if (c === "/" && next === "/") { wordBuf = ""; state = "line"; i += 2; continue; }
      if (c === "/" && next === "*") { state = "block"; i += 2; continue; }
      if (
        c === "/" &&
        (lastSig === "" || regexMayStart.indexOf(lastSig) !== -1 || regexAfterKeyword.has(wordBuf))
      ) {
        wordBuf = ""; state = "regex"; out += c; i++; continue;
      }
      if (isIdentChar(c)) wordBuf += c; else wordBuf = "";
      if (c === "'") state = "single";
      else if (c === '"') state = "double";
      else if (c === "`") state = "template";
      out += c;
      if (c !== " " && c !== "\t" && c !== "\n" && c !== "\r") lastSig = c;
      i++; continue;
    }
    if (state === "line") {
      if (c === "\n") { state = "code"; out += c; }
      i++; continue;
    }
    if (state === "block") {
      if (c === "*" && next === "/") { state = "code"; i += 2; continue; }
      i++; continue;
    }
    if (state === "regex") {
      if (c === "\\") { out += c + (next ?? ""); i += 2; continue; }
      if (c === "[") state = "regexClass";
      else if (c === "/") state = "code";
      out += c; i++; continue;
    }
    if (state === "regexClass") {
      if (c === "\\") { out += c + (next ?? ""); i += 2; continue; }
      if (c === "]") state = "regex";
      out += c; i++; continue;
    }
    if (c === "\\") { out += c + (next ?? ""); i += 2; continue; }
    if (state === "single" && c === "'") state = "code";
    else if (state === "double" && c === '"') state = "code";
    else if (state === "template" && c === "`") state = "code";
    out += c; i++; continue;
  }
  return out;
}

export function minifyHtml(html: string): string {
  // Preserve whitespace-sensitive raw text (<pre>/<textarea>) byte-for-byte.
  const shielded: string[] = [];
  const token = (i: number) => `\u0000NOVA_MINIFY_${i}\u0000`;
  let work = html.replace(/<(pre|textarea)\b[^>]*>[\s\S]*?<\/\1>/gi, (match) => {
    shielded.push(match);
    return token(shielded.length - 1);
  });

  // Collapse whitespace inside <style> (safe: CSS is whitespace-insensitive there).
  work = work.replace(/(<style\b[^>]*>)([\s\S]*?)(<\/style>)/gi, (_m, open, body, close) => {
    const collapsed = body.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\s+/g, " ").trim();
    return `${open}${collapsed}${close}`;
  });

  // Strip JS comments before collapsing whitespace. Otherwise a collapsed `//` line comment
  // would swallow the remainder of the inline script when newlines become spaces.
  work = work.replace(/(<script\b[^>]*>)([\s\S]*?)(<\/script>)/gi, (_m, open, body, close) => {
    const cleaned = stripJsComments(body).replace(/\s+/g, " ").trim();
    return `${open}${cleaned}${close}`;
  });

  const minified = work
    // Remove HTML comments
    .replace(/<!--[\s\S]*?-->/g, "")
    // Collapse multi-space/newline runs between tags
    .replace(/>\s+</g, "><")
    // Collapse redundant spaces
    .replace(/[ \t\r\n]+/g, " ")
    .trim();

  return minified.replace(/\u0000NOVA_MINIFY_(\d+)\u0000/g, (_m, i) => shielded[Number(i)] ?? "");
}

/** One forwarded client telemetry event (F-65), as stored on the DevServer. */
export interface TelemetryEntry {
  name: string;
  at: number;
  data: unknown;
  seq: number;
}

/**
 * The event names the telemetry endpoint accepts: everything the runtime
 * emits plus the plain `error` name embedders use.
 */
const TELEMETRY_EVENT_ALLOWLIST: readonly string[] = [
  "nova:state-changed",
  "nova:form-result",
  "nova:runtime-error",
  "nova:action",
  "nova:invalidated",
  "nova:stream-error",
  "error",
];
const MAX_TELEMETRY_EVENTS = 100;
const MAX_TELEMETRY_BATCH = 50;
/** Each forwarded payload is capped: the runtime truncates and so does the server. */
const MAX_TELEMETRY_DATA_BYTES = 2048;
const TELEMETRY_BODY_MAX_BYTES = 100 * 1024;

function isValidTelemetryEvent(entry: any): boolean {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
  if (typeof entry.name !== "string" || !TELEMETRY_EVENT_ALLOWLIST.includes(entry.name)) return false;
  if (entry.at !== undefined && typeof entry.at !== "number" && typeof entry.at !== "string") return false;
  if (entry.data === undefined || entry.data === null) return true;
  try {
    return Buffer.byteLength(JSON.stringify(entry.data), "utf-8") <= MAX_TELEMETRY_DATA_BYTES;
  } catch {
    return false;
  }
}

/** Bounded body reader for the telemetry endpoint: same pattern as readJsonBody, 100 KB cap. */
export function readTelemetryBody(req: http.IncomingMessage): Promise<any> {
  return new Promise((resolve, reject) => {
    let body = "";
    let settled = false;
    const rejectOnce = (err: Error) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    const resolveOnce = (value: any) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    // An oversized request is not killed mid-read (destroying the socket makes
    // the response undeliverable and breaks keep-alive connections): the body
    // is drained up to a hard cap and the status is remembered for the reply.
    let oversize = false;
    req.on("data", (chunk) => {
      body += chunk;
      if (Buffer.byteLength(body, "utf-8") > TELEMETRY_BODY_MAX_BYTES) {
        oversize = true;
        if (Buffer.byteLength(body, "utf-8") > 1024 * 1024) {
          const err = new Error("Payload too large") as Error & { statusCode?: number };
          err.statusCode = 413;
          rejectOnce(err);
          req.destroy();
        }
      }
    });
    req.on("end", () => {
      if (settled) return;
      if (oversize) {
        const err = new Error("Payload too large") as Error & { statusCode?: number };
        err.statusCode = 413;
        rejectOnce(err);
        return;
      }
      if (!body.trim()) {
        rejectOnce(new Error("Empty body"));
        return;
      }
      try {
        resolveOnce(JSON.parse(body));
      } catch {
        rejectOnce(new Error("Invalid JSON body"));
      }
    });
    req.on("error", (err) => rejectOnce(err instanceof Error ? err : new Error(String(err))));
    req.on("aborted", () => rejectOnce(new Error("Request aborted")));
    req.on("close", () => rejectOnce(new Error("Request closed before body was fully received")));
  });
}

// ---------------------------------------------------------------------------
// F-35: analytics consent and PII redaction (Phase 6)
// ---------------------------------------------------------------------------

/** One ingested client analytics event (F-35), as stored on the DevServer. */
export interface AnalyticsEvent {
  name: string;
  at: number;
  route?: string;
  data?: unknown;
  seq: number;
}

/**
 * The analytics event names the endpoint accepts (F-35): the page view the
 * runtime records once consent is granted, and the author's own `novaTrack`
 * calls (forwarded under `nova-track` with the custom name inside `data`).
 */
const ANALYTICS_EVENT_ALLOWLIST: readonly string[] = ["nova-pageview", "nova-track"];
const MAX_ANALYTICS_EVENTS = 200;
const MAX_ANALYTICS_BATCH = 50;
/** Each analytics payload is capped like a telemetry payload, just tighter. */
const MAX_ANALYTICS_DATA_BYTES = 1024;
const ANALYTICS_BODY_MAX_BYTES = 100 * 1024;

function isValidAnalyticsEvent(entry: any): boolean {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
  if (typeof entry.name !== "string" || !ANALYTICS_EVENT_ALLOWLIST.includes(entry.name)) return false;
  if (entry.at !== undefined && typeof entry.at !== "number" && typeof entry.at !== "string") return false;
  if (entry.route !== undefined && (typeof entry.route !== "string" || entry.route.length > 512)) return false;
  if (entry.data === undefined || entry.data === null) return true;
  try {
    return Buffer.byteLength(JSON.stringify(entry.data), "utf-8") <= MAX_ANALYTICS_DATA_BYTES;
  } catch {
    return false;
  }
}

/** Bounded body reader for the analytics endpoint (same pattern as telemetry). */
export function readAnalyticsBody(req: http.IncomingMessage): Promise<any> {
  return readTelemetryBody(req);
}

/**
 * Redact personally identifiable information from a string (F-35).
 *
 * The patterns are conservative on purpose: an email address, a run of 7+
 * digits (phones, card numbers, IDs), and an IPv4/IPv6 address. Anything that
 * looks deliberate to a person gets out before it reaches a report.
 */
export function redactPiiString(input: string): string {
  if (!input) return input;
  let out = input.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[redacted]");
  out = out.replace(/\b(?:\d[ -]?){13,19}\b/g, "[redacted]");
  out = out.replace(/\b(?:\+?\d[\d ().-]{5,}\d)\b/g, (match) =>
    ((match.match(/\d/g) ?? []).length >= 7 ? "[redacted]" : match)
  );
  out = out.replace(
    /\b(?:\d{1,3}\.){3}\d{1,3}\b|\b(?:[0-9a-f]{1,4}:){2,7}(?:[0-9a-f]{1,4}|:)\b/gi,
    "[redacted]"
  );
  return out;
}

/**
 * Walk a JSON-like value and redact every string in it (F-35).
 *
 * The walk is depth-capped so a cyclic or deeply nested payload cannot hang
 * the server, and Buffers/things without a JSON shape are labeled rather than
 * stringified.
 */
export function redactPiiDeep<T>(value: T, maxDepth = 8): T {
  const walk = (node: unknown, depth: number): unknown => {
    if (typeof node === "string") return redactPiiString(node);
    if (node === null || typeof node !== "object") return node;
    if (depth >= maxDepth) return "[truncated]";
    if (Buffer.isBuffer(node)) return `[buffer ${node.length} bytes]`;
    if (Array.isArray(node)) {
      return node.map((item) => {
        try {
          return walk(item, depth + 1);
        } catch {
          return "[unserializable]";
        }
      });
    }
    const record = node as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(record)) {
      try {
        out[key] = walk(record[key], depth + 1);
      } catch {
        out[key] = "[unserializable]";
      }
    }
    return out;
  };
  // regex.test on a shared stateful regex would corrupt the walk; the
  // redaction re-creates its matches internally, so the walk is stateless.
  return walk(value, 0) as T;
}

/**
 * Count how many strings redactPiiDeep actually changed, so the server can
 * report "this payload had PII and it was removed before it was stored".
 */
export function countRedactedStrings(value: unknown): number {
  let found = 0;
  const walk = (node: unknown, depth: number): void => {
    if (typeof node === "string") {
      if (redactPiiString(node) !== node) found++;
      return;
    }
    if (node === null || typeof node !== "object" || depth >= 8) return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item, depth + 1);
      return;
    }
    for (const key of Object.keys(node as Record<string, unknown>)) {
      walk((node as Record<string, unknown>)[key], depth + 1);
    }
  };
  walk(value, 0);
  return found;
}

/** How deep/long a single analytics event payload may be when stored. */
function clampAnalyticsEntry(entry: AnalyticsEvent): AnalyticsEvent {
  return {
    name: entry.name,
    at: typeof entry.at === "number" ? Math.min(Math.max(Math.floor(entry.at), 0), 8.64e15) : Date.now(),
    route: entry.route ? entry.route.slice(0, 512) : undefined,
    data: entry.data,
    seq: entry.seq,
  };
}

// ---------------------------------------------------------------------------
// F-67 v1: session replay — consented, PII-safe interaction streams
// ---------------------------------------------------------------------------

/** One stored replay interaction event. */
export interface ReplayEvent {
  name: string;
  at: number;
  href?: string;
  data?: unknown;
}

/** The metadata of a stored replay session (no event stream). */
export interface ReplaySessionSummary {
  id: string;
  startedAt: number;
  endedAt?: number;
  routes: string[];
  events: number;
  dropped: number;
  redacted: number;
}

/** One stored replay session: an id, its pages, and its interaction events. */
export interface ReplaySession {
  id: string;
  startedAt: number;
  endedAt?: number;
  routes?: string[];
  events: ReplayEvent[];
  dropped: number;
  redacted: number;
}

/** The event names a replay session may carry (allowlist, like analytics). */
const REPLAY_EVENT_ALLOWLIST: readonly string[] = [
  "replay-start",
  "replay-click",
  "replay-input",
  "replay-nav",
  "replay-error",
  "replay-state",
];
const MAX_REPLAY_SESSIONS = 20;
const MAX_REPLAY_EVENTS_PER_SESSION = 500;
const MAX_REPLAY_BATCH = 50;
const MAX_REPLAY_EVENT_DATA_BYTES = 1024;
const MAX_REPLAY_BODY_BYTES = 100 * 1024;

function isValidReplayEvent(entry: any): boolean {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
  if (typeof entry.name !== "string" || !REPLAY_EVENT_ALLOWLIST.includes(entry.name)) return false;
  if (entry.at !== undefined && typeof entry.at !== "number" && typeof entry.at !== "string") return false;
  if (entry.href !== undefined && (typeof entry.href !== "string" || entry.href.length > 256)) return false;
  if (entry.data === undefined || entry.data === null) return true;
  try {
    return Buffer.byteLength(JSON.stringify(entry.data), "utf-8") <= MAX_REPLAY_EVENT_DATA_BYTES;
  } catch {
    return false;
  }
}

/** Bounded body reader for the replay endpoint (same pattern as analytics). */
export function readReplayBody(req: http.IncomingMessage): Promise<any> {
  return readTelemetryBody(req);
}

// ---------------------------------------------------------------------------
// F-64: feature flags — a flag is a variable in the deploy environment
// ---------------------------------------------------------------------------

/**
 * The `<script>` that puts the deploy environment's variables in front of the
 * compiled app as `window.__NOVA_ENV__` (F-64). Deployed sites get it from
 * `applyEnvironmentConfig` (`nova deploy`); the dev server injects it into the
 * pages it serves, so `getFlag()` behaves the same in preview and production.
 */
export function novaEnvScript(environment: string, vars: Record<string, string>): string {
  const payload = JSON.stringify({ environment, vars }).replace(/</g, "\\u003c");
  return `<script>window.__NOVA_ENV__=${payload};</script>`;
}

/** The runtime flag reader (F-64): `getFlag(name[, fallback])` and friends. */
export const FLAG_RUNTIME_SCRIPT = `
<script id="__nova_flags_runtime">
  (function () {
    function envVars() {
      try {
        var env = window.__NOVA_ENV__;
        return env && env.vars && typeof env.vars === 'object' ? env.vars : {};
      } catch (e) { return {}; }
    }
    window.getFlag = function (name, fallback) {
      if (typeof name !== 'string') return fallback;
      var vars = envVars();
      var value = Object.prototype.hasOwnProperty.call(vars, name) ? vars[name] : undefined;
      return value === undefined ? fallback : value;
    };
    // A flag is "on" by the deploy convention: 'true', '1' or 'on' (any case).
    window.isFlagOn = function (name) {
      var value = window.getFlag(name);
      return typeof value === 'string' && ['true', '1', 'on'].includes(value.toLowerCase());
    };
    window.__novaFlags = function () {
      var vars = envVars();
      var out = {};
      for (var key in vars) out[key] = vars[key];
      return out;
    };
  })();
</script>`;

/**
 * The analytics runtime of a Nova page (F-35).
 *
 * Nothing is recorded before the visitor granted consent (`localStorage
 * nova_analytics:consent`); a granted session records one page view per
 * navigation and whatever the author tracks through `novaTrack()`. Payload
 * strings are redacted before they leave the page and again on the server.
 */
export const ANALYTICS_RUNTIME_SCRIPT = `
<script id="__nova_analytics_runtime">
  (function () {
    var KEY = 'nova_analytics:consent';
    function consent() {
      try {
        var value = window.localStorage.getItem(KEY);
        return value === 'granted' || value === 'denied' ? value : 'unknown';
      } catch (e) { return 'unknown'; }
    }
    function redact(value) {
      if (typeof value === 'string') {
        return value
          .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}/g, '[redacted]')
          .replace(/\\b(?:\\d[ -]?){13,19}\\b/g, '[redacted]')
          .replace(/\\+?\\d[\\d ().-]{5,}\\d/g, function (m) { return (m.match(/\\d/g) || []).length >= 7 ? '[redacted]' : m; })
          .replace(/(?:\\d{1,3}\\.){3}\\d{1,3}/g, '[redacted]');
      }
      if (Array.isArray(value)) return value.map(redact);
      if (value && typeof value === 'object') {
        var out = {};
        for (var key in value) out[key] = redact(value[key]);
        return out;
      }
      return value;
    }
    var pending = [];
    var flushing = false;
    function post(events) {
      try {
        var xhr = new window.XMLHttpRequest();
        xhr.open('POST', '/__nova_api/analytics', true);
        xhr.setRequestHeader('Content-Type', 'application/json');
        xhr.send(JSON.stringify({ events: events }));
      } catch (e) {}
    }
    function flush() {
      if (flushing || !pending.length) return;
      flushing = true;
      var batch = pending.splice(0, 10);
      post(batch);
      flushing = false;
    }
    function record(name, data) {
      if (consent() !== 'granted') return false;
      pending.push({ name: name, at: Date.now(), route: window.location.pathname, data: redact(data || {}) });
      if (pending.length >= 10) flush();
      return true;
    }
    window.novaGetAnalyticsConsent = consent;
    window.novaSetAnalyticsConsent = function (state) {
      if (state !== 'granted' && state !== 'denied' && state !== 'unknown') return consent();
      try { window.localStorage.setItem(KEY, state); } catch (e) {}
      try { window.dispatchEvent(new CustomEvent('nova:consent-changed', { detail: { consent: state } })); } catch (e) {}
      if (state === 'granted') {
        record('nova-pageview');
        flush();
      } else {
        pending = [];
      }
      return state;
    };
    window.novaTrack = function (name, data) {
      if (typeof name !== 'string' || name.length > 128) return false;
      return record('nova-track', { event: name, data: data || {} });
    };
    window.addEventListener('beforeunload', flush);
    if (consent() === 'granted') {
      record('nova-pageview');
      flush();
    }
  })();
</script>`;

/**
 * The session replay runtime of a Nova page (F-67 v1).
 *
 * Replays are two gated doors, and **both** have to be open:
 *  1. the project enabled replay (the page carries `window.__NOVA_REPLAY__`
 *     injected from the manifest's `settings.replay` / `--replay`), and
 *  2. the visitor consented (`localStorage nova_replay:consent` = granted).
 *
 * The recorded session is deliberately low-fidelity *and* PII-safe: it is a
 * stream of interaction events (navigations, clicks with a CSS path, masked
 * form input, state change notices, frontend errors) rather than a DOM
 * snapshot or a video. Input values are replaced by bullets of the value's
 * shape; password fields never leave a value at all. Everything is redacted
 * again on the server before it lands in the ring buffer.
 */
export const REPLAY_RUNTIME_SCRIPT = `
<script id="__nova_replay_runtime">
  (function () {
    var KEY = 'nova_replay:consent';
    function consent() {
      try {
        var value = window.localStorage.getItem(KEY);
        return value === 'granted' || value === 'denied' ? value : 'unknown';
      } catch (e) { return 'unknown'; }
    }
    var cfg = window.__NOVA_REPLAY__;
    if (!cfg || cfg.enabled !== true || !window.localStorage) return;
    var sid = null;
    function newSid() {
      try { return 'r' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10); }
      catch (e) { return 'r0'; }
    }
    /** A CSS-ish path of the clicked element: tag#id.class > tag#id.class, depth-capped. */
    function pathOf(el) {
      var parts = [];
      var node = el;
      var depth = 0;
      while (node && node.nodeType === 1 && depth < 5) {
        var part = String(node.tagName || '').toLowerCase();
        try {
          if (node.id) part += '#' + String(node.id).slice(0, 24);
          else if (node.classList && node.classList.length) part += '.' + String(node.classList[0]).slice(0, 24);
        } catch (e) {}
        parts.unshift(part);
        node = node.parentElement;
        depth++;
      }
      return parts.join(' > ');
    }
    /** Text is echoed only as masked bullets - never the words themselves. */
    function maskText(value) {
      var text = String(value == null ? '' : value);
      var shape = text.replace(/\\S/g, '•');
      return shape.slice(0, 24);
    }
    var pending = [];
    var busy = false;
    function post(session, events) {
      try {
        var xhr = new window.XMLHttpRequest();
        xhr.open('POST', '/__nova_api/replay', true);
        xhr.setRequestHeader('Content-Type', 'application/json');
        xhr.send(JSON.stringify({
          session: { id: session.id, startedAt: session.startedAt, end: session.end },
          events: events
        }));
      } catch (e) {}
    }
    function flush() {
      if (busy || !pending.length) return;
      busy = true;
      var batch = pending.splice(0, 10);
      post(session, batch);
      busy = false;
    }
    var session = null;
    function startSession() {
      session = { id: newSid(), startedAt: Date.now() };
      push('replay-start', { href: maskText(window.location.pathname + window.location.search) });
      flush();
    }
    function push(name, data) {
      if (!session || consent() !== 'granted' || pending.length > 400) return;
      pending.push({ name: name, at: Date.now(), href: window.location.pathname, data: data || {} });
      if (pending.length >= 10) flush();
    }
    window.novaGetReplayConsent = consent;
    window.novaSetReplayConsent = function (state) {
      if (!(state === 'granted' || state === 'denied' || state === 'unknown')) return consent();
      try { window.localStorage.setItem(KEY, state); } catch (e) {}
      try { window.dispatchEvent(new CustomEvent('nova:replay-consent-changed', { detail: { consent: state } })); } catch (e) {}
      if (state === 'granted' && !session) {
        startSession();
      } else if (state !== 'granted') {
        pending = [];
        session = null;
      }
      return state;
    };
    document.addEventListener('click', function (event) {
      var target = event.target;
      if (!target || !target.nodeType) return;
      var data = { target: pathOf(target) };
      if (target.closest && target.closest('a[href]')) {
        try { data.href = String(target.closest('a[href]').getAttribute('href') || '').slice(0, 128); } catch (e) {}
      }
      try { data.text = maskText(target.textContent); } catch (e) {}
      push('replay-click', data);
    }, true);
    document.addEventListener('change', function (event) {
      var target = event.target;
      if (!target || target.type === 'password' || !target.name && !target.id) return;
      var value = String(target.value == null ? '' : target.value);
      push('replay-input', {
        field: String(target.name || target.id).slice(0, 64),
        // Passwords: nothing at all. Others: the shape of the value.
        value: target.type === 'password' ? '[omitted]' : maskText(value),
      });
    }, true);
    window.addEventListener('error', function (event) {
      push('replay-error', { message: String((event && event.message) || 'unknown error').slice(0, 200) });
    });
    window.addEventListener('popstate', function () {
      push('replay-nav', { href: maskText(window.location.pathname + window.location.search) });
    });
    if (consent() === 'granted') startSession();
    window.addEventListener('beforeunload', flush);
    window.addEventListener('pagehide', flush);
  })();
</script>`;

/**
 * The auth runtime of a Nova page (F-33).
 *
 * When an API call answers 401/403/419 the page dispatches `nova:auth-expired`
 * and, if the integrator configured a login page through
 * `window.__NOVA_AUTH__ = { login: '/login' }`, navigates there with a signed
 * return address. `novaReturnTo(fallback)` returns the visitor to where the
 * session expired; an external or protocol-relative return address is refused.
 */
export const AUTH_RUNTIME_SCRIPT = `
<script id="__nova_auth_runtime">
  (function () {
    function intendedUrl() {
      try {
        return window.location.pathname + window.location.search + window.location.hash;
      } catch (e) { return '/'; }
    }
    function authConfig() {
      try {
        var cfg = window.__NOVA_AUTH__;
        return cfg && typeof cfg === 'object' ? cfg : null;
      } catch (e) { return null; }
    }
    function isOnLogin() {
      var cfg = authConfig();
      if (!cfg || typeof cfg.login !== 'string' || !cfg.login) return false;
      var loginPath = String(cfg.login).split('?')[0].split('#')[0];
      try { return window.location.pathname === loginPath; } catch (e) { return false; }
    }
    function safeReturn(value) {
      if (typeof value !== 'string') return null;
      // The return address is a local path only: an external value would
      // hand the login redirect to an attacker (open redirect).
      if (value.charAt(0) !== '/' || value.charAt(1) === '/') return null;
      if (value.indexOf('\\\\') !== -1) return null;
      if (value.indexOf('\\\\x') !== -1) return null;
      return value;
    }
    window.__novaIntendedUrl = intendedUrl;
    window.__novaHandleAuth = function (status, url) {
      status = status | 0;
      if (status !== 401 && status !== 403 && status !== 419) return false;
      try {
        window.dispatchEvent(new CustomEvent('nova:auth-expired', {
          detail: { status: status, url: url || null, returnTo: intendedUrl() }
        }));
      } catch (e) {}
      var cfg = authConfig();
      if (!cfg || typeof cfg.login !== 'string' || !cfg.login || isOnLogin()) return true;
      try {
        window.location.assign(cfg.login + '?return=' + encodeURIComponent(intendedUrl()));
      } catch (e) {}
      return true;
    };
    window.novaReturnTo = function (fallback) {
      var ret = null;
      try {
        var search = window.location.search || '';
        var found = search.match(/[?&]return=([^&]*)/);
        ret = found ? safeReturn(decodeURIComponent(found[1])) : null;
      } catch (e) { ret = null; }
      if (!ret && typeof fallback === 'string') ret = safeReturn(fallback);
      if (!ret) return null;
      try { window.location.assign(ret); } catch (e) {}
      return ret;
    };
  })();
</script>`;


export function readJsonBody(req: http.IncomingMessage): Promise<any> {
  return new Promise((resolve, reject) => {
    let body = "";
    let settled = false;

    const resolveOnce = (value: any) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const rejectOnce = (err: Error) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    req.on("data", (chunk) => {
      if (settled) return;
      body += chunk;
      if (Buffer.byteLength(body, "utf-8") > 5 * 1024 * 1024) {
        rejectOnce(new Error("Payload too large"));
        req.destroy();
      }
    });
    req.on("end", () => {
      if (settled) return;
      if (!body.trim()) {
        resolveOnce({});
        return;
      }
      try {
        resolveOnce(JSON.parse(body));
      } catch {
        rejectOnce(new Error("Invalid JSON body"));
      }
    });
    req.on("error", (err) => rejectOnce(err instanceof Error ? err : new Error(String(err))));
    // Without these handlers a client abort before "end" leaves the promise pending forever,
    // retaining the request closure and leaking the connection slot.
    req.on("aborted", () => rejectOnce(new Error("Request aborted")));
    req.on("close", () => rejectOnce(new Error("Request closed before body was fully received")));
  });
}

export function renderStudioHtml(appName: string, entryFile: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Nova Studio - ${escapeHtml(appName)}</title>
  <script id="__nova_cap_fetch">
    // F-31: prove to the dev server that mutating calls come from the Studio.
    // The token is injected by the server only into this page; another origin
    // cannot read it, so its drive-by copies of these calls fail with 401.
    (function () {
      var cap = window.__NOVA_CAPABILITY__;
      if (!cap || typeof window.fetch !== 'function') return;
      var orig = window.fetch;
      window.fetch = function (input, init) {
        try {
          var url = typeof input === 'string' ? input : (input && input.url) || '';
          if (url.indexOf('/__nova_api/') !== -1) {
            if (!init) init = { method: 'GET' };
            var existing = init.headers;
            if (!existing) {
              init.headers = { 'x-nova-capability': cap };
            } else if (typeof Headers !== 'undefined' && existing instanceof Headers) {
              try { existing.set('x-nova-capability', cap); } catch (e) {}
            } else if (Array.isArray(existing)) {
              var found = false;
              for (var i = 0; i < existing.length; i++) {
                if (existing[i][0] === 'x-nova-capability') { existing[i][1] = cap; found = true; }
              }
              if (!found) existing.push(['x-nova-capability', cap]);
            } else {
              init.headers = Object.assign({}, existing, { 'x-nova-capability': cap });
            }
          }
        } catch (e) {}
        return orig.apply(this, arguments);
      };
    })();
  </script>
  <style>
    :root {
      --bg-base: #090d16;
      --bg-panel: #0f172a;
      --bg-card: #1e293b;
      --bg-hover: #334155;
      --border: #334155;
      --text-main: #f8fafc;
      --text-muted: #94a3b8;
      --accent: #3b82f6;
      --accent-hover: #2563eb;
      --danger: #ef4444;
      --success: #10b981;
      --warning: #f59e0b;
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: var(--bg-base);
      color: var(--text-main);
      height: 100vh;
      display: flex;
      flex-direction: column;
      overflow: hidden;
      font-size: 13px;
    }
    header {
      height: 48px;
      background: var(--bg-panel);
      border-bottom: 1px solid var(--border);
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 0 16px;
      gap: 16px;
      z-index: 10;
    }
    .brand {
      display: flex;
      align-items: center;
      gap: 10px;
      font-weight: 700;
      font-size: 14px;
      letter-spacing: -0.02em;
    }
    .brand-badge {
      background: var(--accent);
      color: #fff;
      padding: 2px 7px;
      border-radius: 4px;
      font-size: 11px;
    }
    .file-pill {
      background: var(--bg-card);
      border: 1px solid var(--border);
      padding: 3px 10px;
      border-radius: 12px;
      color: var(--text-muted);
      font-size: 11px;
      font-family: monospace;
    }
    .toolbar-group {
      display: flex;
      align-items: center;
      gap: 8px;
    }
    .btn {
      background: var(--bg-card);
      border: 1px solid var(--border);
      color: var(--text-main);
      padding: 5px 12px;
      border-radius: 6px;
      font-size: 12px;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 6px;
      transition: all 0.15s ease;
    }
    .btn:hover:not(:disabled) {
      background: var(--bg-hover);
      border-color: #475569;
    }
    .btn:disabled {
      opacity: 0.4;
      cursor: not-allowed;
    }
    .btn-primary {
      background: var(--accent);
      border-color: var(--accent);
      color: #fff;
    }
    .btn-primary:hover:not(:disabled) {
      background: var(--accent-hover);
    }
    .mem-badge {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 4px 10px;
      border-radius: 6px;
      background: var(--bg-card);
      border: 1px solid var(--border);
      font-size: 11px;
      font-family: monospace;
    }
    .mem-indicator {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      background: var(--success);
    }
    .workspace {
      display: flex;
      flex: 1;
      height: calc(100vh - 84px);
      overflow: hidden;
    }
    /* VS Code-style top menu bar */
    .menubar {
      height: 36px;
      background: #181818;
      border-bottom: 1px solid var(--border);
      display: flex;
      align-items: center;
      padding: 0 8px;
      gap: 4px;
      z-index: 20;
    }
    .nova-logo {
      color: #3b82f6;
      font-size: 16px;
      font-weight: 800;
      padding: 0 6px 0 4px;
      user-select: none;
    }
    .menus {
      display: flex;
      align-items: center;
    }
    .menu {
      position: relative;
    }
    .menu-btn {
      background: transparent;
      border: none;
      color: #cccccc;
      font-size: 12.5px;
      padding: 5px 9px;
      cursor: pointer;
      border-radius: 4px;
      font-family: inherit;
    }
    .menu-btn:hover, .menu.open .menu-btn {
      background: var(--bg-hover);
      color: #ffffff;
    }
    .menu-dropdown {
      display: none;
      position: absolute;
      top: 30px;
      left: 0;
      min-width: 230px;
      background: #1f1f1f;
      border: 1px solid #454545;
      border-radius: 6px;
      box-shadow: 0 8px 24px rgba(0,0,0,0.55);
      padding: 5px;
      z-index: 100;
    }
    .menu.open .menu-dropdown { display: block; }
    .menu-item {
      display: flex;
      justify-content: space-between;
      gap: 20px;
      width: 100%;
      background: transparent;
      border: none;
      color: #cccccc;
      font-size: 12.5px;
      padding: 5px 10px;
      cursor: pointer;
      text-align: left;
      border-radius: 4px;
      font-family: inherit;
    }
    .menu-item:hover { background: #04395e; color: #ffffff; }
    .menu-item[disabled] { opacity: 0.4; cursor: default; }
    .menu-item[disabled]:hover { background: transparent; color: #cccccc; }
    .menu-item .key { color: #8b8b8b; font-size: 11px; }
    .menu-sep { height: 1px; background: #454545; margin: 5px 8px; }
    .nav-arrows {
      display: flex;
      align-items: center;
      gap: 2px;
      margin-left: 10px;
    }
    .nav-arrow {
      background: transparent;
      border: none;
      color: #cccccc;
      font-size: 14px;
      padding: 4px 7px;
      cursor: pointer;
      border-radius: 4px;
    }
    .nav-arrow:disabled { opacity: 0.3; cursor: default; }
    .nav-arrow:hover:not(:disabled) { background: var(--bg-hover); }
    .menubar-search {
      flex: 1;
      max-width: 480px;
      margin: 0 auto;
      display: flex;
      justify-content: center;
    }
    .menubar-search input {
      width: 100%;
      background: #2a2a2a;
      border: 1px solid #454545;
      color: #cccccc;
      border-radius: 6px;
      padding: 4px 12px;
      font-size: 12px;
      outline: none;
      font-family: inherit;
    }
    .menubar-search input:focus { border-color: #3b82f6; }
    .menubar-right {
      display: flex;
      align-items: center;
      gap: 2px;
      margin-left: auto;
    }
    .layout-toggle {
      background: transparent;
      border: none;
      color: #cccccc;
      font-size: 14px;
      padding: 4px 8px;
      cursor: pointer;
      border-radius: 4px;
      line-height: 1;
    }
    .layout-toggle:hover { background: var(--bg-hover); }
    .layout-toggle.active { background: #04395e; color: #ffffff; }
    .menu-item .key.arrow { font-size: 10px; }
    .menu-item .check { color: #ffffff; font-size: 11px; width: 14px; display: inline-block; }
    .menu-item .check:empty { display: none; }
    .submenu {
      display: none;
      position: absolute;
      left: 100%;
      top: -5px;
      min-width: 210px;
      background: #1f1f1f;
      border: 1px solid #454545;
      border-radius: 6px;
      box-shadow: 0 8px 24px rgba(0,0,0,0.55);
      padding: 5px;
      z-index: 110;
    }
    .menu-item.has-sub { position: relative; }
    .menu-item.has-sub:hover > .submenu { display: block; }
    .command-palette {
      display: none;
      position: fixed;
      top: 36px;
      left: 50%;
      transform: translateX(-50%);
      width: 560px;
      max-width: 90vw;
      background: #1f1f1f;
      border: 1px solid #454545;
      border-radius: 8px;
      box-shadow: 0 12px 40px rgba(0,0,0,0.6);
      z-index: 300;
      overflow: hidden;
    }
    .command-palette.open { display: block; }
    .command-palette input {
      width: 100%;
      box-sizing: border-box;
      background: #2a2a2a;
      border: 1px solid #3b82f6;
      color: #cccccc;
      padding: 8px 12px;
      font-size: 13px;
      outline: none;
      font-family: inherit;
    }
    .command-palette-list { max-height: 340px; overflow: auto; padding: 4px; }
    .command-row {
      display: flex;
      justify-content: space-between;
      gap: 16px;
      width: 100%;
      background: transparent;
      border: none;
      color: #cccccc;
      font-size: 12.5px;
      padding: 6px 10px;
      cursor: pointer;
      text-align: left;
      border-radius: 4px;
      font-family: inherit;
    }
    .command-row:hover, .command-row.selected { background: #04395e; color: #ffffff; }
    .command-row .key { color: #8b8b8b; font-size: 11px; }
    .studio-modal-backdrop {
      display: none;
      position: fixed;
      inset: 0;
      background: rgba(0,0,0,0.45);
      z-index: 400;
      align-items: center;
      justify-content: center;
    }
    .studio-modal-backdrop.open { display: flex; }
    .studio-modal {
      width: 520px;
      max-width: 92vw;
      max-height: 80vh;
      background: #1f1f1f;
      border: 1px solid #454545;
      border-radius: 8px;
      box-shadow: 0 12px 40px rgba(0,0,0,0.6);
      padding: 16px 18px;
      overflow: auto;
      color: #cccccc;
      font-size: 12.5px;
    }
    .studio-modal h3 { margin: 0 0 10px; color: #ffffff; font-size: 14px; }
    .studio-modal label { display: flex; justify-content: space-between; align-items: center; gap: 12px; margin: 8px 0; }
    .studio-modal input[type="number"], .studio-modal select {
      background: #2a2a2a; border: 1px solid #454545; color: #cccccc;
      border-radius: 4px; padding: 3px 8px; font-size: 12px;
    }
    .studio-modal .modal-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 14px; }
    .findinfiles-row {
      display: block; width: 100%; text-align: left; background: transparent; border: none;
      color: #cccccc; font-size: 12px; font-family: monospace; padding: 4px 8px;
      cursor: pointer; border-radius: 4px;
    }
    .findinfiles-row:hover { background: #04395e; color: #ffffff; }
    /* Activity bar (the far-left icon rail) */
    .activitybar {
      width: 44px;
      background: #181818;
      border-right: 1px solid var(--border);
      display: flex;
      flex-direction: column;
      align-items: center;
      padding-top: 6px;
      gap: 2px;
    }
    .activity-btn {
      width: 40px;
      height: 40px;
      background: transparent;
      border: none;
      color: #858585;
      font-size: 17px;
      cursor: pointer;
      border-radius: 6px;
      position: relative;
    }
    .activity-btn:hover { color: #ffffff; }
    .activity-btn.active { color: #ffffff; }
    .activity-btn.active::before {
      content: "";
      position: absolute;
      left: -2px;
      top: 8px;
      bottom: 8px;
      width: 2px;
      background: #3b82f6;
    }
    /* File explorer tree */
    .explorer-section { flex: 1; display: flex; flex-direction: column; overflow: hidden; }
    .file-tree { flex: 1; overflow: auto; padding: 4px 0; }
    .tree-row {
      display: flex;
      align-items: center;
      gap: 6px;
      padding: 3px 10px;
      cursor: pointer;
      color: #cccccc;
      font-size: 12.5px;
      white-space: nowrap;
      border: none;
      background: transparent;
      width: 100%;
      text-align: left;
      font-family: inherit;
    }
    .tree-row:hover { background: #2a2d2e; }
    .tree-row.active-file { background: #04395e; color: #ffffff; }
    .tree-row .twistie { width: 12px; display: inline-block; text-align: center; font-size: 10px; color: #8b8b8b; }
    .tree-row .icon { font-size: 12px; }
    .tree-children[hidden] { display: none; }
    .sidebar.hidden, .activitybar.hidden, .inspector-sidebar.hidden { display: none; }
    .sidebar {
      width: 280px;
      background: var(--bg-panel);
      border-right: 1px solid var(--border);
      display: flex;
      flex-direction: column;
      overflow: hidden;
    }
    .inspector-sidebar {
      width: 320px;
      background: var(--bg-panel);
      border-left: 1px solid var(--border);
      border-right: none;
    }
    .panel-section {
      padding: 12px 14px;
      border-bottom: 1px solid var(--border);
    }
    .panel-section-title {
      font-size: 11px;
      text-transform: uppercase;
      letter-spacing: 0.05em;
      color: var(--text-muted);
      font-weight: 700;
      margin-bottom: 10px;
      display: flex;
      align-items: center;
      justify-content: space-between;
    }
    .palette-grid {
      display: grid;
      grid-template-columns: repeat(2, 1fr);
      gap: 8px;
    }
    /* The library grid scrolls on its own so a full catalog never pushes the
       component tree below the fold of the sidebar. */
    #library-grid {
      max-height: 132px;
      overflow-y: auto;
      align-content: start;
    }
    .palette-btn {
      padding: 8px;
      background: var(--bg-card);
      border: 1px solid var(--border);
      border-radius: 6px;
      color: var(--text-main);
      cursor: grab;
      user-select: none;
      text-align: center;
      font-size: 12px;
      font-weight: 500;
      transition: all 0.15s ease;
    }
    .palette-btn:active {
      cursor: grabbing;
    }
    .palette-btn:hover {
      background: var(--bg-hover);
      border-color: var(--accent);
      color: #fff;
    }
    .tree-scroll {
      flex: 1;
      overflow-y: auto;
      padding: 8px;
    }
    .tree-node {
      padding: 6px 8px;
      border-radius: 4px;
      cursor: pointer;
      display: flex;
      align-items: center;
      gap: 6px;
      user-select: none;
      font-size: 12px;
      margin-bottom: 2px;
      border-top: 2px solid transparent;
      border-bottom: 2px solid transparent;
      transition: background 0.15s ease, border-color 0.15s ease;
    }
    .tree-node[draggable="true"] {
      cursor: grab;
    }
    .tree-node[draggable="true"]:active {
      cursor: grabbing;
    }
    .tree-node.dragging {
      opacity: 0.35;
      background: rgba(56, 189, 248, 0.15);
    }
    .tree-node.drop-before {
      border-top-color: var(--accent) !important;
    }
    .tree-node.drop-after {
      border-bottom-color: var(--accent) !important;
    }
    .tree-node.drop-inside {
      outline: 2px dashed var(--accent) !important;
      outline-offset: -2px;
      background: rgba(56, 189, 248, 0.1) !important;
    }
    .tree-node:hover {
      background: var(--bg-card);
    }
    .tree-node.selected {
      background: #1e3a8a;
      color: #bfdbfe;
      font-weight: 600;
    }
    .tree-node-type {
      color: var(--accent);
      font-weight: 600;
    }
    .tree-node.selected .tree-node-type {
      color: #60a5fa;
    }
    .tree-node-info {
      color: var(--text-muted);
      font-size: 11px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      flex: 1;
    }
    .canvas-container {
      flex: 1;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      background: #020617;
      background-image: radial-gradient(#1e293b 1px, transparent 1px);
      background-size: 20px 20px;
      position: relative;
      overflow: auto;
      padding: 24px;
    }
    .viewport-bar {
      margin-bottom: 12px;
      display: flex;
      align-items: center;
      gap: 10px;
      background: var(--bg-panel);
      padding: 6px 12px;
      border-radius: 6px;
      border: 1px solid var(--border);
      font-size: 11px;
      color: var(--text-muted);
      flex-wrap: wrap;
    }
    .viewport-group {
      display: flex;
      align-items: center;
      gap: 6px;
    }
    .viewport-divider {
      width: 1px;
      height: 16px;
      background: var(--border);
      margin: 0 2px;
    }
    .view-mode-btn {
      background: transparent;
      border: none;
      color: var(--text-muted);
      cursor: pointer;
      padding: 3px 8px;
      border-radius: 4px;
      font-size: 11px;
      font-weight: 500;
      transition: all 0.15s ease;
    }
    .view-mode-btn.active {
      background: var(--bg-card);
      color: var(--accent);
      font-weight: 600;
      box-shadow: 0 1px 3px rgba(0, 0, 0, 0.2);
    }
    .viewport-mode-btn {
      background: transparent;
      border: none;
      color: var(--text-muted);
      cursor: pointer;
      padding: 3px 8px;
      border-radius: 4px;
      font-size: 11px;
    }
    .viewport-mode-btn.active {
      background: var(--bg-card);
      color: var(--text-main);
      font-weight: 600;
    }
    .viewport-select {
      background: var(--bg-card);
      border: 1px solid var(--border);
      color: var(--text-main);
      padding: 3px 8px;
      border-radius: 4px;
      font-size: 11px;
      font-weight: 500;
      outline: none;
      cursor: pointer;
    }
    .viewport-select:focus {
      border-color: var(--accent);
    }
    .bp-pills-group {
      display: flex;
      align-items: center;
      gap: 2px;
      background: var(--bg-base);
      padding: 2px;
      border-radius: 4px;
      border: 1px solid var(--border);
    }
    .bp-pill {
      background: transparent;
      border: none;
      color: var(--text-muted);
      padding: 2px 7px;
      font-size: 10px;
      font-weight: 600;
      border-radius: 3px;
      cursor: pointer;
      transition: all 0.15s ease;
    }
    .bp-pill:hover {
      color: var(--text-main);
      background: rgba(255, 255, 255, 0.05);
    }
    .bp-pill.active {
      background: var(--accent);
      color: #ffffff;
      box-shadow: 0 1px 3px rgba(0, 0, 0, 0.3);
    }
    .dim-inputs-group {
      display: flex;
      align-items: center;
      gap: 4px;
      font-family: ui-monospace, Menlo, Monaco, Consolas, monospace;
      font-size: 11px;
    }
    .dim-input {
      width: 52px;
      padding: 2px 5px;
      font-size: 11px;
      font-family: ui-monospace, Menlo, Monaco, Consolas, monospace;
      background: var(--bg-card);
      border: 1px solid var(--border);
      border-radius: 4px;
      color: var(--text-main);
      text-align: center;
      outline: none;
    }
    .dim-input:focus {
      border-color: var(--accent);
    }
    .dim-sep {
      color: var(--text-muted);
      font-size: 10px;
    }
    .icon-toggle-btn {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      background: transparent;
      border: 1px solid var(--border);
      color: var(--text-muted);
      cursor: pointer;
      padding: 3px 8px;
      border-radius: 4px;
      font-size: 11px;
      font-weight: 500;
      transition: all 0.15s ease;
    }
    .icon-toggle-btn:hover {
      background: var(--bg-card);
      color: var(--text-main);
    }
    .icon-toggle-btn.active {
      background: var(--bg-card);
      border-color: var(--accent);
      color: var(--accent);
      font-weight: 600;
    }
    .viewport-spec-badge {
      font-family: ui-monospace, Menlo, Monaco, Consolas, monospace;
      font-size: 10px;
      font-weight: 600;
      padding: 2px 7px;
      background: rgba(255, 255, 255, 0.06);
      border-radius: 4px;
      color: var(--text-muted);
      letter-spacing: 0.2px;
      margin-left: auto;
    }
    .overflow-badge {
      font-family: ui-monospace, Menlo, Monaco, Consolas, monospace;
      font-size: 10px;
      font-weight: 700;
      padding: 2px 7px;
      margin-left: 6px;
      background: rgba(239, 68, 68, 0.16);
      border: 1px solid rgba(239, 68, 68, 0.45);
      border-radius: 4px;
      color: #fca5a5;
      letter-spacing: 0.2px;
      align-items: center;
      gap: 4px;
    }
    #studio-stage {
      width: 100%;
      height: 100%;
      flex: 1;
      display: flex;
      gap: 16px;
      overflow: hidden;
      min-height: 0;
      align-items: stretch;
      justify-content: center;
    }
    #studio-stage.stage-canvas #canvas-wrapper {
      display: flex;
      flex: 1;
      width: 100%;
      height: 100%;
    }
    #studio-stage.stage-canvas #editor-wrapper {
      display: none !important;
    }
    #studio-stage.stage-code #canvas-wrapper {
      display: none !important;
    }
    #studio-stage.stage-code #editor-wrapper {
      display: flex !important;
      flex: 1;
      width: 100%;
      max-width: 100%;
      height: 100%;
    }
    #studio-stage.stage-split #canvas-wrapper {
      display: flex;
      flex: 1 1 50%;
      max-width: 50%;
      height: 100%;
    }
    #studio-stage.stage-split #editor-wrapper {
      display: flex !important;
      flex: 1 1 50%;
      max-width: 50%;
      height: 100%;
    }
    #canvas-wrapper {
      width: 100%;
      height: 100%;
      max-width: 100%;
      background: var(--bg-workspace, #0c1017);
      background-image: radial-gradient(rgba(255, 255, 255, 0.08) 1px, transparent 1px);
      background-size: 20px 20px;
      border-radius: 8px;
      box-shadow: inset 0 0 0 1px var(--border);
      overflow: auto;
      display: flex;
      align-items: flex-start;
      justify-content: center;
      padding: 24px;
      box-sizing: border-box;
      position: relative;
    }
    #canvas-scaler {
      display: flex;
      align-items: center;
      justify-content: center;
      transform-origin: top center;
      transition: transform 0.18s cubic-bezier(0.16, 1, 0.3, 1);
      margin: auto;
    }
    #device-shell {
      position: relative;
      display: flex;
      flex-direction: column;
      background: #ffffff;
      box-shadow: 0 20px 40px -10px rgba(0, 0, 0, 0.6);
      transition: width 0.22s cubic-bezier(0.16, 1, 0.3, 1), height 0.22s cubic-bezier(0.16, 1, 0.3, 1), border-radius 0.2s ease, padding 0.2s ease;
      box-sizing: border-box;
    }
    #device-shell.device-frameless {
      border-radius: 8px;
      border: 1px solid var(--border);
      padding: 0;
      overflow: hidden;
    }
    #device-shell.device-responsive {
      width: 100%;
      height: 100%;
      border-radius: 8px;
      border: 1px solid var(--border);
      padding: 0;
      overflow: hidden;
    }
    #device-shell.device-frame-active {
      background: #181d27;
      box-shadow: 0 0 0 3px #2d3442, 0 0 0 6px #0f131a, 0 25px 60px -12px rgba(0, 0, 0, 0.85);
      border: 1px solid rgba(255, 255, 255, 0.15);
    }
    #device-shell.device-frame-active.device-mobile {
      border-radius: 46px;
      padding: 12px;
    }
    #device-shell.device-frame-active.device-tablet {
      border-radius: 28px;
      padding: 14px;
    }
    #device-shell.device-frame-active.device-desktop {
      border-radius: 12px;
      padding: 10px 10px 18px 10px;
    }
    #device-shell.device-frame-active #preview-frame {
      border-radius: 36px;
    }
    #device-shell.device-frame-active.device-tablet #preview-frame {
      border-radius: 18px;
    }
    #device-shell.device-frame-active.device-desktop #preview-frame {
      border-radius: 6px;
    }
    #preview-frame {
      width: 100%;
      height: 100%;
      border: none;
      background: #ffffff;
      flex: 1;
      display: block;
    }
    .device-notch {
      display: none;
      position: absolute;
      top: 18px;
      left: 50%;
      transform: translateX(-50%);
      width: 90px;
      height: 24px;
      background: #000000;
      border-radius: 14px;
      z-index: 100;
      align-items: center;
      justify-content: space-between;
      padding: 0 10px;
      pointer-events: none;
      box-shadow: 0 2px 4px rgba(0, 0, 0, 0.4);
    }
    .device-notch .notch-camera {
      width: 10px;
      height: 10px;
      background: #0d121c;
      border-radius: 50%;
      border: 1px solid rgba(255, 255, 255, 0.15);
    }
    .device-notch .notch-speaker {
      width: 32px;
      height: 3px;
      background: #1e2533;
      border-radius: 2px;
    }
    .device-home-bar {
      display: none;
      position: absolute;
      bottom: 18px;
      left: 50%;
      transform: translateX(-50%);
      width: 110px;
      height: 4px;
      background: rgba(255, 255, 255, 0.5);
      border-radius: 3px;
      z-index: 100;
      pointer-events: none;
    }
    #device-shell.device-frame-active.device-mobile .device-notch,
    #device-shell.device-frame-active.device-mobile .device-home-bar {
      display: flex;
    }
    #device-shell.device-frame-active.device-mobile.device-landscape .device-notch {
      top: 50%;
      left: 18px;
      transform: translateY(-50%) rotate(90deg);
    }
    #device-shell.device-frame-active.device-mobile.device-landscape .device-home-bar {
      bottom: 50%;
      left: auto;
      right: 18px;
      transform: translateY(50%) rotate(90deg);
    }
    #editor-wrapper {
      display: flex;
      flex-direction: column;
      background: #090d16;
      border: 1px solid var(--border);
      border-radius: 8px;
      box-shadow: 0 20px 30px -10px rgba(0, 0, 0, 0.6);
      overflow: hidden;
      position: relative;
    }
    .editor-header {
      height: 38px;
      min-height: 38px;
      background: var(--bg-panel);
      border-bottom: 1px solid var(--border);
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 0 12px;
      gap: 8px;
    }
    .editor-title-row {
      display: flex;
      align-items: center;
      gap: 8px;
    }
    .editor-tab-pill {
      display: flex;
      align-items: center;
      gap: 6px;
      font-size: 12px;
      font-family: ui-monospace, Menlo, Monaco, Consolas, monospace;
      color: var(--text-main);
      padding: 3px 8px;
      background: var(--bg-card);
      border-radius: 4px;
      border: 1px solid var(--border);
    }
    .editor-actions {
      display: flex;
      align-items: center;
      gap: 8px;
    }
    .btn-sm {
      padding: 3px 8px;
      font-size: 11px;
    }
    .btn-primary {
      background: var(--accent);
      color: #0f172a;
      border-color: var(--accent);
      font-weight: 600;
    }
    .btn-primary:hover {
      opacity: 0.9;
    }
    .diag-badge-clean {
      font-size: 11px;
      color: var(--success);
      background: rgba(16, 185, 129, 0.12);
      border: 1px solid rgba(16, 185, 129, 0.3);
      padding: 2px 8px;
      border-radius: 4px;
      font-family: monospace;
    }
    .diag-badge-error {
      font-size: 11px;
      color: var(--danger);
      background: rgba(239, 68, 68, 0.12);
      border: 1px solid rgba(239, 68, 68, 0.3);
      padding: 2px 8px;
      border-radius: 4px;
      font-family: monospace;
      cursor: pointer;
    }
    .editor-body {
      flex: 1;
      display: flex;
      min-height: 0;
      position: relative;
      overflow: hidden;
      background: #090d16;
    }
    .editor-gutter {
      width: 44px;
      min-width: 44px;
      background: #0d1322;
      border-right: 1px solid var(--border);
      color: #475569;
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      font-size: 12px;
      line-height: 20px;
      padding: 12px 6px;
      text-align: right;
      user-select: none;
      overflow: hidden;
      box-sizing: border-box;
      white-space: pre;
    }
    .editor-content-area {
      flex: 1;
      position: relative;
      height: 100%;
      min-width: 0;
      overflow: hidden;
    }
    .editor-highlight, .editor-textarea {
      position: absolute;
      top: 0;
      left: 0;
      width: 100%;
      height: 100%;
      margin: 0;
      padding: 12px;
      box-sizing: border-box;
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      font-size: 13px;
      line-height: 20px;
      tab-size: 2;
      white-space: pre;
      word-wrap: normal;
    }
    .editor-highlight {
      pointer-events: none;
      overflow: hidden;
      color: #f8fafc;
      background: transparent;
      border: none;
      z-index: 1;
    }
    .editor-highlight code {
      font-family: inherit;
      font-size: inherit;
      line-height: inherit;
    }
    .editor-textarea {
      color: transparent;
      caret-color: #38bdf8;
      background: transparent;
      border: none;
      outline: none;
      resize: none;
      overflow: auto;
      z-index: 2;
    }
    .editor-footer {
      padding: 6px 12px;
      background: #1e1115;
      border-top: 1px solid #7f1d1d;
      color: #fca5a5;
      font-size: 11px;
      font-family: monospace;
      display: flex;
      align-items: center;
      gap: 6px;
    }
    .inspector-scroll {
      flex: 1;
      overflow-y: auto;
    }
    .field-row {
      margin-bottom: 10px;
    }
    .field-label {
      display: block;
      font-size: 11px;
      color: var(--text-muted);
      margin-bottom: 4px;
      font-weight: 500;
    }
    .field-input, .field-select {
      width: 100%;
      background: var(--bg-card);
      border: 1px solid var(--border);
      color: var(--text-main);
      padding: 6px 8px;
      border-radius: 4px;
      font-size: 12px;
      font-family: inherit;
    }
    .field-input:focus, .field-select:focus {
      outline: none;
      border-color: var(--accent);
    }
    .field-grid {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 8px;
    }
    .danger-btn {
      width: 100%;
      background: #450a0a;
      border: 1px solid #7f1d1d;
      color: #fca5a5;
      padding: 6px 12px;
      border-radius: 4px;
      cursor: pointer;
      font-size: 12px;
      transition: all 0.15s ease;
    }
    .danger-btn:hover {
      background: #7f1d1d;
      color: #fee2e2;
    }
    .empty-state {
      padding: 24px 16px;
      text-align: center;
      color: var(--text-muted);
      font-size: 12px;
    }
    .inspector-tab-bar {
      display: flex;
      border-bottom: 1px solid var(--border);
      background: var(--bg-panel);
    }
    .inspector-tab-btn {
      flex: 1;
      padding: 8px 12px;
      font-size: 12px;
      font-weight: 500;
      color: var(--text-muted);
      background: transparent;
      border: none;
      cursor: pointer;
      border-bottom: 2px solid transparent;
      transition: all 0.15s ease;
    }
    .inspector-tab-btn:hover {
      color: var(--text-main);
    }
    .inspector-tab-btn.active {
      color: var(--accent);
      border-bottom-color: var(--accent);
      font-weight: 600;
      background: rgba(56, 189, 248, 0.05);
    }
    .state-item-card {
      background: var(--bg-card);
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 10px;
      margin-bottom: 8px;
    }
    .state-item-header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      margin-bottom: 6px;
    }
    .state-key-name {
      font-size: 12px;
      font-weight: 600;
      font-family: monospace;
      color: var(--accent);
    }
    .state-type-badge {
      font-size: 10px;
      padding: 1px 6px;
      border-radius: 4px;
      background: rgba(148, 163, 184, 0.1);
      color: var(--text-muted);
    }
    .action-presets-row {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      margin-top: 6px;
    }
    .action-preset-btn {
      background: rgba(56, 189, 248, 0.1);
      border: 1px solid rgba(56, 189, 248, 0.25);
      color: var(--accent);
      padding: 3px 8px;
      border-radius: 4px;
      font-size: 11px;
      cursor: pointer;
      font-family: monospace;
      transition: all 0.15s ease;
    }
    .action-preset-btn:hover {
      background: var(--accent);
      color: #0f172a;
      border-color: var(--accent);
    }
    .color-picker-row {
      display: flex;
      align-items: center;
      gap: 8px;
    }
    .color-picker-input {
      -webkit-appearance: none;
      -moz-appearance: none;
      appearance: none;
      width: 32px;
      height: 32px;
      padding: 0;
      border: 1px solid var(--border);
      border-radius: 4px;
      cursor: pointer;
      background: transparent;
    }
    .color-picker-input::-webkit-color-swatch-wrapper {
      padding: 0;
    }
    .color-picker-input::-webkit-color-swatch {
      border: none;
      border-radius: 3px;
    }
    .color-picker-input::-moz-color-swatch {
      border: none;
      border-radius: 3px;
    }
    .theme-save-btn {
      width: 100%;
      background: var(--accent);
      color: #0f172a;
      border: none;
      padding: 8px 12px;
      border-radius: 6px;
      font-weight: 600;
      font-size: 12px;
      cursor: pointer;
      transition: all 0.15s ease;
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
    }
    .theme-save-btn:hover {
      opacity: 0.9;
      transform: translateY(-1px);
    }
    .range-slider-row {
      display: flex;
      align-items: center;
      gap: 8px;
    }
    .range-slider-input {
      flex: 1;
      accent-color: var(--accent);
    }
    .range-val-badge {
      font-size: 11px;
      font-family: monospace;
      color: var(--accent);
      min-width: 36px;
      text-align: right;
    /* Multi-Page Route Navigation */
    .route-nav-bar {
      display: flex;
      align-items: center;
      gap: 6px;
      margin-bottom: 8px;
      font-size: 11px;
      overflow-x: auto;
      padding: 2px 0;
      width: 100%;
    }
    .route-pill {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      background: var(--bg-panel);
      border: 1px solid var(--border);
      border-radius: 4px;
      padding: 3px 8px;
      font-size: 11px;
      color: var(--text-muted);
      cursor: pointer;
      transition: all 0.15s ease;
      font-family: ui-monospace, Menlo, Monaco, Consolas, monospace;
      white-space: nowrap;
    }
    .route-pill:hover {
      color: var(--text-main);
      border-color: var(--text-muted);
    }
    .route-pill.active {
      background: var(--bg-card);
      border-color: var(--accent);
      color: var(--accent);
      font-weight: 600;
    }
    .route-add-btn {
      display: inline-flex;
      align-items: center;
      gap: 3px;
      background: transparent;
      border: 1px dashed var(--border);
      border-radius: 4px;
      padding: 3px 8px;
      font-size: 11px;
      color: var(--text-muted);
      cursor: pointer;
      transition: all 0.15s ease;
      white-space: nowrap;
    }
    .route-add-btn:hover {
      border-color: var(--accent);
      color: var(--accent);
    }

    /* State Timeline & Time-Travel Debugger */
    .timeline-controls-bar {
      display: flex;
      flex-direction: column;
      gap: 8px;
      padding: 8px 10px;
      background: var(--bg-card);
      border-radius: 6px;
      border: 1px solid var(--border);
      margin-bottom: 12px;
    }
    .timeline-ctrl-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
    }
    .timeline-btn {
      background: transparent;
      border: 1px solid var(--border);
      color: var(--text-muted);
      border-radius: 4px;
      padding: 3px 8px;
      font-size: 11px;
      font-weight: 500;
      cursor: pointer;
      transition: all 0.15s ease;
      display: inline-flex;
      align-items: center;
      gap: 4px;
    }
    .timeline-btn:hover {
      color: var(--text-main);
      background: rgba(255, 255, 255, 0.05);
      border-color: var(--text-muted);
    }
    .timeline-btn.active {
      background: var(--accent);
      color: #0f172a;
      border-color: var(--accent);
      font-weight: 600;
    }
    .timeline-btn:disabled {
      opacity: 0.4;
      cursor: not-allowed;
    }
    .timeline-scrubber {
      width: 100%;
      accent-color: var(--accent);
      cursor: pointer;
      height: 4px;
    }
    .rec-indicator {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      font-size: 10px;
      font-weight: 700;
      color: #ef4444;
      letter-spacing: 0.5px;
    }
    .rec-dot {
      width: 6px;
      height: 6px;
      border-radius: 50%;
      background: #ef4444;
      display: inline-block;
      animation: pulse-rec 1.2s infinite ease-in-out;
    }
    @keyframes pulse-rec {
      0% { transform: scale(0.9); opacity: 0.6; }
      50% { transform: scale(1.3); opacity: 1; }
      100% { transform: scale(0.9); opacity: 0.6; }
    }

    /* Motion timeline editor (GAP-MOT-02) */
    .panel-group { margin-bottom: 14px; }
    .panel-group-title {
      font-size: 10px;
      text-transform: uppercase;
      letter-spacing: 0.6px;
      color: var(--text-muted);
      margin-bottom: 6px;
      font-weight: 700;
    }
    .pb-btn {
      background: transparent;
      border: 1px solid var(--border);
      color: var(--text-muted);
      border-radius: 4px;
      padding: 3px 9px;
      font-size: 11px;
      cursor: pointer;
    }
    .pb-btn:hover { color: var(--text-main); border-color: var(--text-muted); }
    .pb-btn.primary { background: var(--accent); color: #0f172a; border-color: var(--accent); font-weight: 600; }
    .motion-playhead-row { padding: 6px 0; }
    .motion-playhead-row input[type="range"] { accent-color: var(--accent); }
    .motion-kf-card {
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 6px 8px;
      margin-bottom: 6px;
      background: var(--bg-card);
    }
    .motion-kf-prop { display: flex; gap: 6px; margin-top: 4px; }
    .motion-kf-prop .field-input { flex: 1; }
    .motion-preview-code {
      background: #0b1220;
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 8px;
      font-size: 10px;
      color: #93c5fd;
      white-space: pre-wrap;
      max-height: 160px;
      overflow: auto;
    }
    .timeline-stream {
      display: flex;
      flex-direction: column;
      gap: 6px;
      margin-top: 8px;
    }
    .timeline-card {
      padding: 8px 10px;
      background: var(--bg-card);
      border: 1px solid var(--border);
      border-radius: 6px;
      cursor: pointer;
      transition: all 0.15s ease;
      position: relative;
    }
    .timeline-card:hover {
      border-color: var(--text-muted);
      transform: translateX(2px);
    }
    .timeline-card.active {
      border-color: var(--accent);
      background: rgba(56, 189, 248, 0.08);
      box-shadow: 0 0 0 1px var(--accent);
    }
    .timeline-card.active::before {
      content: '';
      position: absolute;
      left: 0;
      top: 0;
      bottom: 0;
      width: 3px;
      background: var(--accent);
      border-radius: 6px 0 0 6px;
    }
    .timeline-card-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      margin-bottom: 4px;
    }
    .timeline-step-badge {
      font-size: 10px;
      font-weight: 700;
      font-family: ui-monospace, Menlo, Monaco, Consolas, monospace;
      padding: 1px 5px;
      border-radius: 3px;
      background: rgba(255, 255, 255, 0.08);
      color: var(--text-main);
    }
    .timeline-time {
      font-size: 10px;
      color: var(--text-muted);
      font-family: ui-monospace, Menlo, Monaco, Consolas, monospace;
    }
    .timeline-action {
      font-size: 11px;
      font-weight: 600;
      color: var(--accent);
      font-family: ui-monospace, Menlo, Monaco, Consolas, monospace;
      word-break: break-all;
    }
    .timeline-diff-tag {
      font-size: 10px;
      font-family: ui-monospace, Menlo, Monaco, Consolas, monospace;
      color: #4ade80;
      background: rgba(74, 222, 128, 0.1);
      padding: 2px 6px;
      border-radius: 3px;
      display: inline-block;
      margin-top: 4px;
    }
  </style>
</head>
<body>
  <div class="menubar" id="menubar">
    <span class="nova-logo">◈</span>
    <nav class="menus" id="menus">
      <div class="menu" data-menu>
        <button class="menu-btn">File</button>
        <div class="menu-dropdown">
          <button class="menu-item" onclick="menuAction(newScratchFile)">New Text File<span class="key">Ctrl+Insert</span></button>
          <button class="menu-item" onclick="menuAction(promptNewRoute)">New Page Route…<span class="key">Ctrl+N</span></button>
          <button class="menu-item" onclick="menuAction(newStudioWindow)">New Window</button>
          <div class="menu-sep"></div>
          <button class="menu-item" onclick="menuAction(focusExplorer)">Open File…<span class="key">Ctrl+P</span></button>
          <button class="menu-item" data-fill="recent">Open Recent<span class="key arrow">▸</span>
            <div class="submenu" id="submenu-recent"></div>
          </button>
          <div class="menu-sep"></div>
          <button class="menu-item" onclick="menuAction(saveEditorAs)">Save As…</button>
          <button class="menu-item" disabled>Save All<span class="key">Ctrl+K S</span></button>
          <div class="menu-sep"></div>
          <button class="menu-item" onclick="menuAction(shareCopyLink)">Share<span class="key arrow">▸</span>
            <div class="submenu">
              <div class="menu-item" role="menuitem" tabindex="0" onclick="menuAction(shareCopyLink)">Copy Studio Link</div>
            </div>
          </button>
          <button class="menu-item" data-toggle="autosave" onclick="menuAction(toggleAutoSave)">Auto Save</button>
          <button class="menu-item" onclick="menuAction(openSettingsModal)">Preferences<span class="key arrow">▸</span>
            <div class="submenu">
              <div class="menu-item" role="menuitem" tabindex="0" onclick="menuAction(openSettingsModal)">Settings</div>
              <div class="menu-item" role="menuitem" tabindex="0" onclick="menuAction(showShortcutsModal)">Keyboard Shortcuts</div>
            </div>
          </button>
          <div class="menu-sep"></div>
          <button class="menu-item" onclick="menuAction(() => clickBtn('btn-revert-code'))">Revert File</button>
          <button class="menu-item" onclick="menuAction(() => viewMode('canvas'))">Close Editor<span class="key">Ctrl+W</span></button>
          <button class="menu-item" onclick="menuAction(() => window.close())">Close Window</button>
          <div class="menu-sep"></div>
          <button class="menu-item" onclick="menuAction(() => exportProject())">Exit</button>
        </div>
      </div>
      <div class="menu" data-menu>
        <button class="menu-btn">Edit</button>
        <div class="menu-dropdown">
          <button class="menu-item" onclick="menuAction(() => clickBtn('btn-undo'))">Undo<span class="key">Ctrl+Z</span></button>
          <button class="menu-item" onclick="menuAction(() => clickBtn('btn-redo'))">Redo<span class="key">Ctrl+Y</span></button>
          <div class="menu-sep"></div>
          <button class="menu-item" onclick="menuAction(() => editorExec('cut'))">Cut<span class="key">Ctrl+X</span></button>
          <button class="menu-item" onclick="menuAction(() => editorExec('copy'))">Copy<span class="key">Ctrl+C</span></button>
          <button class="menu-item" onclick="menuAction(() => editorExec('paste'))">Paste<span class="key">Ctrl+V</span></button>
          <div class="menu-sep"></div>
          <button class="menu-item" onclick="menuAction(() => editorPrompt('find'))">Find<span class="key">Ctrl+F</span></button>
          <button class="menu-item" onclick="menuAction(() => editorPrompt('replace'))">Replace<span class="key">Ctrl+H</span></button>
          <button class="menu-item" onclick="menuAction(editorFindInFiles)">Find in Files<span class="key">Ctrl+Shift+F</span></button>
          <button class="menu-item" onclick="menuAction(editorReplaceInFiles)">Replace in Files<span class="key">Ctrl+Shift+H</span></button>
          <div class="menu-sep"></div>
          <button class="menu-item" onclick="menuAction(editorToggleComment)">Toggle Line Comment<span class="key">Ctrl+/</span></button>
          <button class="menu-item" onclick="menuAction(editorToggleBlockComment)">Toggle Block Comment<span class="key">Shift+Alt+A</span></button>
          <button class="menu-item" disabled>Emmet: Expand Abbreviation</button>
        </div>
      </div>
      <div class="menu" data-menu>
        <button class="menu-btn">Selection</button>
        <div class="menu-dropdown">
          <button class="menu-item" onclick="menuAction(() => editorExec('selectAll'))">Select All<span class="key">Ctrl+A</span></button>
          <button class="menu-item" onclick="menuAction(editorSelectLine)">Select Line<span class="key">Ctrl+L</span></button>
          <button class="menu-item" onclick="menuAction(editorExpandSelection)">Expand Selection<span class="key">Shift+Alt+→</span></button>
          <div class="menu-sep"></div>
          <button class="menu-item" onclick="menuAction(() => editorCopyLines(false))">Copy Line Up<span class="key">Shift+Alt+↑</span></button>
          <button class="menu-item" onclick="menuAction(() => editorCopyLines(true))">Copy Line Down<span class="key">Shift+Alt+↓</span></button>
          <button class="menu-item" onclick="menuAction(() => editorMoveLines(-1))">Move Line Up<span class="key">Alt+↑</span></button>
          <button class="menu-item" onclick="menuAction(() => editorMoveLines(1))">Move Line Down<span class="key">Alt+↓</span></button>
          <div class="menu-sep"></div>
          <button class="menu-item" disabled>Add Cursor Above</button>
          <button class="menu-item" disabled>Add Cursor Below</button>
          <button class="menu-item" disabled>Select All Occurrences</button>
        </div>
      </div>
      <div class="menu" data-menu>
        <button class="menu-btn">View</button>
        <div class="menu-dropdown">
          <button class="menu-item" onclick="menuAction(openCommandPalette)">Command Palette…<span class="key">Ctrl+Shift+P</span></button>
          <div class="menu-sep"></div>
          <button class="menu-item" data-fill="appearance">Appearance<span class="key arrow">▸</span>
            <div class="submenu">
              <div class="menu-item" role="menuitem" tabindex="0" onclick="menuAction(toggleFullscreen)">Full Screen<span class="key">F11</span></div>
              <div class="menu-item" role="menuitem" tabindex="0" onclick="menuAction(() => editorZoom(1))">Zoom In<span class="key">Ctrl+=</span></div>
              <div class="menu-item" role="menuitem" tabindex="0" onclick="menuAction(() => editorZoom(-1))">Zoom Out<span class="key">Ctrl+-</span></div>
              <div class="menu-item" role="menuitem" tabindex="0" onclick="menuAction(() => editorZoom(0))">Reset Zoom<span class="key">Ctrl+0</span></div>
              <div class="menu-sep"></div>
              <div class="menu-item" role="menuitem" tabindex="0" data-toggle="wordwrap" onclick="menuAction(toggleWordWrap)">Word Wrap</div>
            </div>
          </button>
          <button class="menu-item" onclick="menuAction(() => viewMode('split'))">Editor Layout<span class="key arrow">▸</span>
            <div class="submenu">
              <div class="menu-item" role="menuitem" tabindex="0" onclick="menuAction(() => viewMode('canvas'))">Single (Browser)</div>
              <div class="menu-item" role="menuitem" tabindex="0" onclick="menuAction(() => viewMode('split'))">Split (Code + Browser)</div>
              <div class="menu-item" role="menuitem" tabindex="0" onclick="menuAction(() => viewMode('code'))">Single (Code)</div>
            </div>
          </button>
          <div class="menu-sep"></div>
          <button class="menu-item" onclick="menuAction(() => activityShow('explorer'))">Explorer<span class="key">Ctrl+Shift+E</span></button>
          <button class="menu-item" onclick="menuAction(() => activityShow('elements'))">Elements<span class="key">Ctrl+Shift+O</span></button>
          <button class="menu-item" disabled>Source Control</button>
          <button class="menu-item" disabled>Extensions</button>
          <div class="menu-sep"></div>
          <button class="menu-item" onclick="menuAction(() => viewMode('canvas'))">Browser<span class="key">Ctrl+2</span></button>
          <button class="menu-item" onclick="menuAction(showProblems)">Problems<span class="key">Ctrl+Shift+M</span></button>
          <button class="menu-item" disabled>Output</button>
          <button class="menu-item" onclick="menuAction(() => runTerminalCommand(''))">Terminal</button>
        </div>
      </div>
      <div class="menu" data-menu>
        <button class="menu-btn">Go</button>
        <div class="menu-dropdown">
          <button class="menu-item" onclick="menuAction(() => navGo(-1))">Back<span class="key">Alt+←</span></button>
          <button class="menu-item" onclick="menuAction(() => navGo(1))">Forward<span class="key">Alt+→</span></button>
          <button class="menu-item" onclick="menuAction(goToLastEdit)">Last Edit Location<span class="key">Ctrl+K Ctrl+Q</span></button>
          <div class="menu-sep"></div>
          <button class="menu-item" onclick="menuAction(() => viewMode('code'))">Switch Editor<span class="key arrow">▸</span>
            <div class="submenu">
              <div class="menu-item" role="menuitem" tabindex="0" onclick="menuAction(() => viewMode('code'))">Code Editor</div>
              <div class="menu-item" role="menuitem" tabindex="0" onclick="menuAction(() => viewMode('canvas'))">Browser Preview</div>
            </div>
          </button>
          <div class="menu-sep"></div>
          <button class="menu-item" onclick="menuAction(focusExplorer)">Go to File…<span class="key">Ctrl+P</span></button>
          <button class="menu-item" disabled>Go to Symbol in Workspace…</button>
          <button class="menu-item" disabled>Go to Definition<span class="key">F12</span></button>
          <button class="menu-item" disabled>Go to References<span class="key">Shift+F12</span></button>
          <div class="menu-sep"></div>
          <button class="menu-item" onclick="menuAction(editorGoToLine)">Go to Line/Column…<span class="key">Ctrl+G</span></button>
          <button class="menu-item" onclick="menuAction(editorGoToBracket)">Go to Bracket</button>
          <div class="menu-sep"></div>
          <button class="menu-item" onclick="menuAction(() => gotoProblem(1))">Next Problem<span class="key">F8</span></button>
          <button class="menu-item" onclick="menuAction(() => gotoProblem(-1))">Previous Problem<span class="key">Shift+F8</span></button>
        </div>
      </div>
      <div class="menu" data-menu>
        <button class="menu-btn">Run</button>
        <div class="menu-dropdown">
          <button class="menu-item" onclick="menuAction(() => clickBtn('btn-refresh'))">Reload Canvas<span class="key">Ctrl+R</span></button>
          <button class="menu-item" onclick="menuAction(() => runTerminalCommand('nova build --minify'))">Run Build</button>
          <div class="menu-sep"></div>
          <button class="menu-item" disabled>Start Debugging<span class="key">F5</span></button>
          <button class="menu-item" disabled>Run Without Debugging<span class="key">Ctrl+F5</span></button>
          <button class="menu-item" disabled>Toggle Breakpoint<span class="key">F9</span></button>
        </div>
      </div>
      <div class="menu" data-menu>
        <button class="menu-btn">Terminal</button>
        <div class="menu-dropdown">
          <button class="menu-item" onclick="menuAction(() => runTerminalCommand(''))">New Terminal<span class="key">Ctrl+Shift+\`</span></button>
          <div class="menu-sep"></div>
          <button class="menu-item" onclick="menuAction(() => runTerminalCommand('nova build --minify'))">Run Build Task…<span class="key">Ctrl+Shift+B</span></button>
          <button class="menu-item" onclick="menuAction(() => runTerminalCommand('nova dev'))">Run Task: Dev Server</button>
          <button class="menu-item" onclick="menuAction(runActiveFile)">Run Active File</button>
          <div class="menu-sep"></div>
          <button class="menu-item" disabled>Terminate Task…</button>
          <button class="menu-item" disabled>Configure Tasks…</button>
        </div>
      </div>
      <div class="menu" data-menu>
        <button class="menu-btn">Help</button>
        <div class="menu-dropdown">
          <button class="menu-item" onclick="menuAction(showWelcome)">Welcome</button>
          <button class="menu-item" onclick="menuAction(openCommandPalette)">Show All Commands<span class="key">Ctrl+Shift+P</span></button>
          <button class="menu-item" onclick="menuAction(showDocumentation)">Documentation</button>
          <button class="menu-item" onclick="menuAction(insertPlayground)">Editor Playground</button>
          <div class="menu-sep"></div>
          <button class="menu-item" onclick="menuAction(showShortcutsModal)">Keyboard Shortcuts Reference</button>
          <button class="menu-item" onclick="menuAction(() => runTerminalCommand('nova update'))">Check for Updates…</button>
          <div class="menu-sep"></div>
          <button class="menu-item" onclick="menuAction(showPrivacy)">Privacy Statement</button>
          <button class="menu-item" onclick="menuAction(toggleDevtools)">Toggle Developer Tools</button>
          <div class="menu-sep"></div>
          <button class="menu-item" onclick="menuAction(showAbout)">About</button>
        </div>
      </div>
    </nav>
    <div class="nav-arrows">
      <button class="nav-arrow" id="nav-back" onclick="navGo(-1)" title="Back (Alt+Left)" disabled>←</button>
      <button class="nav-arrow" id="nav-forward" onclick="navGo(1)" title="Forward (Alt+Right)" disabled>→</button>
    </div>
    <div class="menubar-search">
      <input id="command-search" type="search" placeholder="Search files and commands" oninput="onCommandSearch(this.value)" onkeydown="onSearchKeydown(event)">
    </div>
    <div class="menubar-right">
      <button class="layout-toggle" id="lt-sidebar" onclick="toggleSidebarPanel()" title="Toggle Primary Side Bar">◧</button>
      <button class="layout-toggle" id="lt-inspector" onclick="toggleInspectorPanel()" title="Toggle Secondary Side Bar">◨</button>
      <span class="file-pill" style="margin-left:6px;">${escapeHtml(entryFile)}</span>
    </div>
  </div>

  <header>
    <div class="brand">
      <span>Nova Studio</span>
      <span class="brand-badge">Visual Engine</span>
      <span class="file-pill">${escapeHtml(entryFile)}</span>
    </div>

    <div class="toolbar-group">
      <button class="btn" id="btn-undo" title="Undo (Ctrl+Z)" disabled>Undo</button>
      <button class="btn" id="btn-redo" title="Redo (Ctrl+Y)" disabled>Redo</button>
      <button class="btn" id="btn-refresh" title="Reload Canvas">Reload</button>
      <button class="btn" id="btn-assets" onclick="openAssetsPanel()" title="Project assets — import, insert, remove">Assets</button>
  <button class="btn" id="btn-design" onclick="openDesignPanel()" title="Design — fonts, palette, gradient">Design</button>
      <button class="btn" id="btn-lqip" onclick="toggleLqip()" title="Blur-up placeholders in the preview (LQIP)">LQIP: on</button>
    </div>

    <div class="toolbar-group">
      <div class="mem-badge" id="mem-badge" title="Process RSS Memory vs ${PERFORMANCE_LIMITS.devServerRssBudgetMb} MB Budget">
        <span class="mem-indicator" id="mem-indicator"></span>
        <span id="mem-text">RSS: -- MB / ${PERFORMANCE_LIMITS.devServerRssBudgetMb} MB</span>
      </div>
      <div class="mem-badge" id="job-badge" title="Pipeline worker status (GAP-RT-01 Phase C)">
        <span class="mem-indicator" id="job-indicator"></span>
        <span id="job-text">pipeline: idle</span>
      </div>
      <div class="mem-badge" id="gov-badge" title="Memory governor (RT-02) — thins caches under pressure">
        <span class="mem-indicator" id="gov-indicator"></span>
        <span id="gov-text">memory: normal</span>
      </div>
    </div>
  </header>

  <div class="workspace">
    <nav class="activitybar" id="activitybar">
      <button class="activity-btn active" id="ab-explorer" onclick="activityShow('explorer')" title="Explorer (Ctrl+Shift+E)">📁</button>
      <button class="activity-btn" id="ab-elements" onclick="activityShow('elements')" title="Elements">🧩</button>
      <button class="activity-btn" id="ab-assets" onclick="activityShow('assets')" title="Assets">🖼</button>
      <button class="activity-btn" id="ab-search" onclick="focusExplorer()" title="Search files">🔍</button>
    </nav>
    <aside class="sidebar">
      <div class="explorer-section" id="explorer-view">
        <div class="panel-section" style="padding-bottom: 6px;">
          <div class="panel-section-title" id="explorer-root-label">EXPLORER</div>
        </div>
        <div class="file-tree" id="file-tree">
          <div class="empty-state">Loading project files...</div>
        </div>
      </div>
      <div id="elements-view" style="display: none; flex-direction: column; flex: 1; overflow: hidden;">
      <div class="panel-section">
        <div class="panel-section-title">Element Palette</div>
        <div class="palette-grid">
          <button class="palette-btn" draggable="true" ondragstart="startPaletteDrag(event, 'View')" ondragend="endDrag(event)" onclick="insertElement('View')">+ View</button>
          <button class="palette-btn" draggable="true" ondragstart="startPaletteDrag(event, 'Text')" ondragend="endDrag(event)" onclick="insertElement('Text')">+ Text</button>
          <button class="palette-btn" draggable="true" ondragstart="startPaletteDrag(event, 'Button')" ondragend="endDrag(event)" onclick="insertElement('Button')">+ Button</button>
          <button class="palette-btn" draggable="true" ondragstart="startPaletteDrag(event, 'Image')" ondragend="endDrag(event)" onclick="insertElement('Image')">+ Image</button>
          <button class="palette-btn" draggable="true" ondragstart="startPaletteDrag(event, 'If')" ondragend="endDrag(event)" onclick="insertElement('If')">+ If</button>
          <button class="palette-btn" draggable="true" ondragstart="startPaletteDrag(event, 'For')" ondragend="endDrag(event)" onclick="insertElement('For')">+ For</button>
          <button class="palette-btn" draggable="true" ondragstart="startPaletteDrag(event, 'Container')" ondragend="endDrag(event)" onclick="insertElement('Container')">+ Container</button>
          <button class="palette-btn" draggable="true" ondragstart="startPaletteDrag(event, 'Card')" ondragend="endDrag(event)" onclick="insertElement('Card')">+ Card</button>
          <button class="palette-btn" draggable="true" ondragstart="startPaletteDrag(event, 'Grid')" ondragend="endDrag(event)" onclick="insertElement('Grid')">+ Grid</button>
          <button class="palette-btn" draggable="true" ondragstart="startPaletteDrag(event, 'Section')" ondragend="endDrag(event)" onclick="insertElement('Section')">+ Section</button>
          <button class="palette-btn" draggable="true" ondragstart="startPaletteDrag(event, 'Nav')" ondragend="endDrag(event)" onclick="insertElement('Nav')">+ Nav</button>
          <button class="palette-btn" draggable="true" ondragstart="startPaletteDrag(event, 'Heading')" ondragend="endDrag(event)" onclick="insertElement('Heading')">+ Heading</button>
          <button class="palette-btn" draggable="true" ondragstart="startPaletteDrag(event, 'Link')" ondragend="endDrag(event)" onclick="insertElement('Link')">+ Link</button>
          <button class="palette-btn" draggable="true" ondragstart="startPaletteDrag(event, 'List')" ondragend="endDrag(event)" onclick="insertElement('List')">+ List</button>
          <button class="palette-btn" draggable="true" ondragstart="startPaletteDrag(event, 'Item')" ondragend="endDrag(event)" onclick="insertElement('Item')">+ Item</button>
          <button class="palette-btn" draggable="true" ondragstart="startPaletteDrag(event, 'Form')" ondragend="endDrag(event)" onclick="insertElement('Form')">+ Form</button>
          <button class="palette-btn" draggable="true" ondragstart="startPaletteDrag(event, 'Label')" ondragend="endDrag(event)" onclick="insertElement('Label')">+ Label</button>
          <button class="palette-btn" draggable="true" ondragstart="startPaletteDrag(event, 'Input')" ondragend="endDrag(event)" onclick="insertElement('Input')">+ Input</button>
          <button class="palette-btn" draggable="true" ondragstart="startPaletteDrag(event, 'Textarea')" ondragend="endDrag(event)" onclick="insertElement('Textarea')">+ Textarea</button>
          <button class="palette-btn" draggable="true" ondragstart="startPaletteDrag(event, 'Select')" ondragend="endDrag(event)" onclick="insertElement('Select')">+ Select</button>
          <button class="palette-btn" draggable="true" ondragstart="startPaletteDrag(event, 'Table')" ondragend="endDrag(event)" onclick="insertElement('Table')">+ Table</button>
<button class="palette-btn" draggable="true" ondragstart="startPaletteDrag(event, 'Video')" ondragend="endDrag(event)" onclick="insertElement('Video')">+ Video</button>
<button class="palette-btn" draggable="true" ondragstart="startPaletteDrag(event, 'Audio')" ondragend="endDrag(event)" onclick="insertElement('Audio')">+ Audio</button>
<button class="palette-btn" draggable="true" ondragstart="startPaletteDrag(event, 'Svg')" ondragend="endDrag(event)" onclick="insertElement('Svg')">+ Svg</button>
        </div>
      </div>

      <div class="panel-section" id="library-section" style="display: none;">
        <div class="panel-section-title">
          <label class="btn" style="padding:2px 8px; font-size:11px; cursor:pointer; gap:4px;" onclick="toggleLibrarySection()" id="library-toggle">▸ Library</label>
          <span></span>
        </div>
        <div id="library-content" style="display: none;">
          <input id="library-search" type="search" placeholder="Search library..." oninput="renderLibraryGrid(this.value)" style="width:100%; padding:6px 10px; margin-bottom:8px; border-radius:6px; border:1px solid var(--border); background:var(--bg-card); color:var(--text-main); font-size:12px; box-sizing:border-box;" />
          <div class="palette-grid" id="library-grid"></div>
        </div>
      </div>

      <div class="panel-section" id="custom-palette-section" style="display: none;">
        <div class="panel-section-title">Custom Components</div>
        <div class="palette-grid" id="custom-palette-grid"></div>
      </div>

      <div class="panel-section" style="padding-bottom: 4px;">
        <div class="panel-section-title">Component Tree</div>
      </div>
      <div class="tree-scroll" id="tree-container">
        <div class="empty-state">Loading document hierarchy...</div>
      </div>
      </div>
    </aside>

    <main class="canvas-container">
      <div class="route-nav-bar" id="route-nav-bar">
        <span style="font-size:11px; color:var(--text-muted); font-weight:600; margin-right:4px;">Route:</span>
        <div id="route-pills-container" style="display:flex; align-items:center; gap:4px; flex-wrap:wrap;">
          <button class="route-pill active" onclick="switchRoute('/')" data-route="/">/ (${escapeHtml(entryFile)})</button>
        </div>
        <button class="route-add-btn" onclick="promptNewRoute()" title="Create new page route">+ Page</button>
      </div>

      <div class="viewport-bar">
        <div class="viewport-group">
          <span>View:</span>
          <button class="view-mode-btn" id="btn-view-canvas" onclick="setViewMode('canvas', this)" title="Preview canvas only (Ctrl+2)">Browser (Ctrl+2)</button>
          <button class="view-mode-btn active" id="btn-view-split" onclick="setViewMode('split', this)" title="Code in one bar, browser in the other (Ctrl+3)">Code + Browser (Ctrl+3)</button>
          <button class="view-mode-btn" id="btn-view-code" onclick="setViewMode('code', this)" title="Full in-studio code editor (Ctrl+1)">Code (Ctrl+1)</button>
        </div>
        <div class="viewport-divider"></div>
        <div class="viewport-group" id="viewport-size-group">
          <select id="device-preset-select" class="viewport-select" onchange="setDevicePreset(this.value)" title="Choose Device Preset">
            <option value="responsive">Responsive (100%)</option>
            <option value="desktop-1440">Desktop (1440 × 900)</option>
            <option value="ipad-pro">iPad Pro (1024 × 1366)</option>
            <option value="ipad-air">iPad Air (768 × 1024)</option>
            <option value="iphone-16-pro">iPhone 16 Pro (393 × 852)</option>
            <option value="iphone-se">iPhone SE (375 × 667)</option>
            <option value="pixel-8">Pixel 8 (412 × 915)</option>
            <option value="custom">Custom...</option>
          </select>

          <div class="bp-pills-group" id="bp-pills-group">
            <button class="bp-pill" data-bp="xs" onclick="setBreakpoint('xs')" title="Extra Small (&lt;640px)">XS</button>
            <button class="bp-pill" data-bp="sm" onclick="setBreakpoint('sm')" title="Small (640px)">SM</button>
            <button class="bp-pill" data-bp="md" onclick="setBreakpoint('md')" title="Medium (768px)">MD</button>
            <button class="bp-pill" data-bp="lg" onclick="setBreakpoint('lg')" title="Large (1024px)">LG</button>
            <button class="bp-pill" data-bp="xl" onclick="setBreakpoint('xl')" title="Extra Large (1280px)">XL</button>
            <button class="bp-pill" data-bp="2xl" onclick="setBreakpoint('2xl')" title="2X Large (1536px)">2XL</button>
          </div>

          <div class="dim-inputs-group">
            <input type="number" id="dim-w" class="dim-input" value="100" min="200" max="3840" onchange="onCustomDimensionChange()" oninput="onCustomDimensionInput()" title="Width (px)">
            <span class="dim-sep">×</span>
            <input type="number" id="dim-h" class="dim-input" value="100" min="200" max="2560" onchange="onCustomDimensionChange()" oninput="onCustomDimensionInput()" title="Height (px)">
          </div>

          <button class="icon-toggle-btn" id="btn-orientation-toggle" onclick="toggleOrientation()" title="Rotate (Portrait / Landscape)">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21.5 2v6h-6M21.34 15.57a10 10 0 1 1-.57-8.38l5.67-5.67"/></svg>
          </button>

          <button class="icon-toggle-btn active" id="btn-device-frame-toggle" onclick="toggleDeviceFrame()" title="Toggle Realistic Device Hardware Frame">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="5" y="2" width="14" height="20" rx="2" ry="2"></rect><line x1="12" y1="18" x2="12.01" y2="18"></line></svg>
            <span>Frame</span>
          </button>

          <div class="viewport-divider"></div>

          <div class="zoom-group">
            <select id="canvas-zoom-select" class="viewport-select" onchange="setZoom(this.value)" title="Canvas Zoom Level">
              <option value="fit" selected>Fit</option>
              <option value="0.5">50%</option>
              <option value="0.75">75%</option>
              <option value="1">100%</option>
              <option value="1.25">125%</option>
            </select>
          </div>

          <span id="viewport-spec-badge" class="viewport-spec-badge">Responsive • 100%</span>
          <span id="overflow-badge" class="overflow-badge" style="display:none;" title="Preview content overflows the simulated viewport">Overflow</span>
        </div>
      </div>

      <div id="studio-stage" class="stage-split">
        <div id="canvas-wrapper">
          <div id="canvas-scaler">
            <div id="device-shell" class="device-frameless device-responsive">
              <div id="device-hardware-notch" class="device-notch">
                <span class="notch-camera"></span>
                <span class="notch-speaker"></span>
              </div>
              <iframe id="preview-frame" src="/" title="Nova Preview Canvas" sandbox="allow-scripts allow-same-origin allow-forms"></iframe>
              <div id="device-hardware-home-bar" class="device-home-bar"></div>
            </div>
          </div>
        </div>

        <div id="editor-wrapper">
          <div class="editor-header">
            <div class="editor-title-row">
              <span class="editor-tab-pill">
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path><polyline points="14 2 14 8 20 8"></polyline></svg>
                <span id="editor-filename">${escapeHtml(entryFile)}</span>
                <span id="editor-dirty-indicator" style="display: none; color: var(--accent); margin-left: 2px;">*</span>
              </span>
              <select id="editor-component-select" class="field-select" style="width: auto; padding: 2px 6px; font-size: 11px; height: 24px;" onchange="switchEditorComponent(this.value)">
                <option value="${escapeHtml(appName)}">${escapeHtml(entryFile)}</option>
              </select>
            </div>
            <div class="editor-actions">
              <span id="editor-diagnostics-badge" class="diag-badge-clean">0 Errors</span>
              <button class="btn btn-sm" id="btn-revert-code" onclick="revertEditorSource()" title="Discard changes and reload from disk">Revert</button>
              <button class="btn btn-sm btn-primary" id="btn-save-code" onclick="saveEditorSource()" title="Compile, Validate & Hot-Reload (Ctrl+S)">
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="20 6 9 17 4 12"></polyline></svg>
                Apply Code
              </button>
            </div>
          </div>

          <div class="editor-body">
            <div class="editor-gutter" id="editor-gutter">1</div>
            <div class="editor-content-area">
              <pre class="editor-highlight" id="editor-highlight" aria-hidden="true"><code id="editor-code-display"></code></pre>
              <textarea class="editor-textarea" id="editor-textarea" spellcheck="false" autocomplete="off" autocapitalize="off" placeholder="Write Nova DSL code here..."></textarea>
            </div>
          </div>

          <div class="editor-footer" id="editor-footer" style="display: none;">
            <div class="editor-error-msg" id="editor-error-msg"></div>
          </div>

          <div id="editor-conflict" style="display:none; border-top:1px solid var(--border); background: var(--bg-panel, #1e293b); padding:10px 12px;">
            <div style="display:flex; align-items:center; gap:8px; margin-bottom:8px;">
              <strong style="color: var(--accent, #f43f5e);">Source conflict</strong>
              <span style="font-size:11px; color: var(--text-muted);">This file changed on disk while you were editing. Choose how to resolve it — nothing is overwritten silently.</span>
            </div>
            <div style="display:grid; grid-template-columns: 1fr 1fr 1fr; gap:8px; max-height:220px;">
              <div>
                <div style="font-size:10px; text-transform:uppercase; color:var(--text-muted); margin-bottom:4px;">Base (loaded)</div>
                <pre id="conflict-base" style="margin:0; max-height:180px; overflow:auto; font-size:11px; background:#0f172a; padding:6px; border-radius:4px; white-space:pre-wrap;"></pre>
              </div>
              <div>
                <div style="font-size:10px; text-transform:uppercase; color:var(--text-muted); margin-bottom:4px;">Yours (editor)</div>
                <pre id="conflict-ours" style="margin:0; max-height:180px; overflow:auto; font-size:11px; background:#0f172a; padding:6px; border-radius:4px; white-space:pre-wrap;"></pre>
              </div>
              <div>
                <div style="font-size:10px; text-transform:uppercase; color:var(--text-muted); margin-bottom:4px;">Disk (current)</div>
                <pre id="conflict-theirs" style="margin:0; max-height:180px; overflow:auto; font-size:11px; background:#0f172a; padding:6px; border-radius:4px; white-space:pre-wrap;"></pre>
              </div>
            </div>
            <div style="display:flex; gap:8px; margin-top:10px; justify-content:flex-end;">
              <button class="btn btn-sm" id="btn-conflict-theirs" onclick="resolveSourceConflict('theirs')">Take Disk</button>
              <button class="btn btn-sm" id="btn-conflict-merged" onclick="resolveSourceConflict('merged')">Use Merged</button>
              <button class="btn btn-sm btn-primary" id="btn-conflict-mine" onclick="resolveSourceConflict('mine')">Keep Mine</button>
            </div>
          </div>
        </div>
      </div>
    </main>

    <aside class="sidebar inspector-sidebar">
      <div class="inspector-tab-bar">
        <button class="inspector-tab-btn active" id="tab-btn-properties" onclick="switchInspectorTab('properties')">Properties</button>
        <button class="inspector-tab-btn" id="tab-btn-state" onclick="switchInspectorTab('state')">State & Props</button>
        <button class="inspector-tab-btn" id="tab-btn-timeline" onclick="switchInspectorTab('timeline')">Timeline ⏱</button>
        <button class="inspector-tab-btn" id="tab-btn-motion" onclick="switchInspectorTab('motion')">Motion ▶</button>
        <button class="inspector-tab-btn" id="tab-btn-theme" onclick="switchInspectorTab('theme')">Theme & Tokens</button>
      </div>

      <div class="panel-section">
        <div class="panel-section-title" id="inspector-section-title">Element Inspector</div>
        <div id="inspector-header" style="font-size: 12px; color: var(--text-muted); font-family: monospace;">No element selected</div>
      </div>

      <div class="inspector-scroll" id="inspector-body">
        <div class="empty-state">Select an element on canvas or tree to edit its properties & styles.</div>
      </div>
    </aside>
  </div>

  <script>
    let activeDoc = null;
    let selectedId = null;
    let canUndo = false;
    let canRedo = false;

    let activeInspectorTab = 'properties';
    let liveState = {};
    let projectStateDefs = [];
    let projectPropsDefs = [];

    let customComponents = [];
    const THEME_PRESETS = ${JSON.stringify(NOVA_THEME_PRESETS)};
    let currentTheme = 'dark';
    let currentThemePreset = '';
    let currentThemeTokens = {
      primaryColor: '#38bdf8',
      secondaryColor: '#818cf8',
      accentColor: '#ec4899',
      backgroundColor: '#0f172a',
      borderRadius: '8px',
      animation: {
        enabled: false,
        type: 'liquid-mesh',
        speed: 12,
        fluidity: 40
      }
    };

    let activeDrag = null;

    function themePresetByName(name) {
      for (var i = 0; i < THEME_PRESETS.length; i++) {
        if (THEME_PRESETS[i].name === name) return THEME_PRESETS[i];
      }
      return null;
    }

    function themePreviewMode() {
      if (currentTheme === 'light') return 'light';
      if (currentTheme === 'dark') return 'dark';
      try {
        return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
      } catch (e) {
        return 'dark';
      }
    }

    function setThemeMode(mode) {
      currentTheme = mode;
      var preset = themePresetByName(currentThemePreset);
      if (preset) {
        currentThemeTokens = Object.assign({}, currentThemeTokens, preset[themePreviewMode()], {
          animation: currentThemeTokens.animation
        });
      }
      renderThemeInspector();
    }

    function applyThemePreset(name) {
      var preset = themePresetByName(name);
      if (!preset) return;
      currentThemePreset = preset.name;
      currentThemeTokens = Object.assign({}, currentThemeTokens, preset[themePreviewMode()], {
        animation: currentThemeTokens.animation
      });
      renderThemeInspector();
    }

    function startPaletteDrag(e, elementType) {
      activeDrag = { type: 'palette_insert', elementType };
      if (e && e.dataTransfer) {
        e.dataTransfer.setData('text/plain', elementType);
        e.dataTransfer.effectAllowed = 'copy';
      }
      sendToPreview({ type: 'nova:parent_drag_start', drag: activeDrag });
    }

    function startNodeDrag(e, nodeId) {
      activeDrag = { type: 'node_move', nodeId };
      if (e && e.dataTransfer) {
        e.dataTransfer.setData('text/plain', nodeId);
        e.dataTransfer.effectAllowed = 'move';
      }
      sendToPreview({ type: 'nova:parent_drag_start', drag: activeDrag });
    }

    function endDrag(e) {
      activeDrag = null;
      document.querySelectorAll('.tree-node').forEach(n => {
        n.classList.remove('dragging', 'drop-before', 'drop-after', 'drop-inside');
      });
      sendToPreview({ type: 'nova:parent_drag_end' });
    }

    const treeContainer = document.getElementById('tree-container');
    const customPaletteSection = document.getElementById('custom-palette-section');
    const customPaletteGrid = document.getElementById('custom-palette-grid');
    const inspectorBody = document.getElementById('inspector-body');
    const inspectorHeader = document.getElementById('inspector-header');
    const inspectorSectionTitle = document.getElementById('inspector-section-title');
    const tabBtnProperties = document.getElementById('tab-btn-properties');
    const tabBtnState = document.getElementById('tab-btn-state');
    const tabBtnTimeline = document.getElementById('tab-btn-timeline');
    const tabBtnMotion = document.getElementById('tab-btn-motion');
    const tabBtnTheme = document.getElementById('tab-btn-theme');
    const routePillsContainer = document.getElementById('route-pills-container');
    const previewFrame = document.getElementById('preview-frame');
    // GAP-SEC-04 Phase B: with ?desktop=1 (the Tauri shell) the preview runs
    // in its own window and origin; the Studio talks to it through the
    // server relay instead of the embedded iframe.
    const desktopPreview = /(?:\\?|&)desktop=1(?:&|$)/.test(window.location.search);
    if (desktopPreview) {
      previewFrame.style.display = 'none';
      const note = document.createElement('div');
      note.id = 'desktop-preview-note';
      note.style.cssText = 'position:absolute;inset:0;display:flex;align-items:center;justify-content:center;color:#94a3b8;font-size:0.9rem;text-align:center;padding:2rem;pointer-events:none;';
      note.textContent = 'The preview is open in its own window. Click elements there to edit them here.';
      if (previewFrame.parentElement) previewFrame.parentElement.appendChild(note);
    }
    function sendToPreview(msg) {
      if (desktopPreview) {
        fetch('/__nova_preview/send', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ role: 'studio', message: msg })
        }).catch(function () {});
        return;
      }
      if (previewFrame && previewFrame.contentWindow) {
        previewFrame.contentWindow.postMessage(msg, '*');
      }
    }
    if (desktopPreview) {
      try {
        const relay = new EventSource('/__nova_preview/events?role=studio');
        relay.onmessage = function (event) {
          let msg;
          try { msg = JSON.parse(event.data); } catch (err) { return; }
          if (msg.type === 'nova:overflow_result') {
            applyOverflowBadge(!!msg.overX, !!msg.overY);
            return;
          }
          // Reuse the iframe message handler verbatim: relay messages are
          // dispatched as if they came from the embedded preview.
          try {
            window.dispatchEvent(new MessageEvent('message', {
              data: msg,
              origin: window.location.origin,
              source: previewFrame.contentWindow
            }));
          } catch (err) {}
        };
      } catch (err) {}
    }

    function reloadPreview() {
      if (desktopPreview) {
        sendToPreview({ type: 'nova:reload' });
        return;
      }
      if (previewFrame) previewFrame.src = previewFrame.src;
    }

    // Blur-up placeholders in the preview (LQIP): every local image of the
    // preview asks the server for a tiny placeholder and shows it, on top of
    // the dominant colour, until the real image has loaded.
    const lqipSeen = new WeakSet();
    let lqipEnabled = true;

    // ------------------------------------------------------------------
    // VS Code-style shell: menus, activity bar, file explorer, nav history.
    // ------------------------------------------------------------------

    function menuAction(fn) {
      closeAllMenus();
      try { fn(); } catch (err) { console.error(err); }
    }
    function clickBtn(id) {
      const btn = document.getElementById(id);
      if (btn) btn.click();
    }
    function closeAllMenus() {
      document.querySelectorAll('.menu.open').forEach(m => m.classList.remove('open'));
    }
    function showAbout() {
      alert('Nova Studio — the visual engine for the Nova platform.\\nProjects are self-hosted; nothing leaves the machine.');
    }
    function editorExec(cmd) {
      const ta = document.getElementById('code-textarea') || document.querySelector('#editor-wrapper textarea');
      if (!ta) return;
      ta.focus();
      if (cmd === 'selectAll') { ta.select(); return; }
      try { document.execCommand(cmd); } catch (e) {}
    }
    function editorSelectLine() {
      const ta = document.getElementById('code-textarea') || document.querySelector('#editor-wrapper textarea');
      if (!ta) return;
      ta.focus();
      const value = ta.value;
      let start = value.lastIndexOf('\\n', ta.selectionStart - 1) + 1;
      let end = value.indexOf('\\n', ta.selectionEnd);
      if (end === -1) end = value.length;
      ta.setSelectionRange(start, end);
    }
    function editorPrompt(cmd) {
      const ta = document.getElementById('code-textarea') || document.querySelector('#editor-wrapper textarea');
      if (!ta) return;
      ta.focus();
      const query = prompt(cmd === 'find' ? 'Find:' : 'Find and replace with (comma):', '');
      if (!query) return;
      if (cmd === 'find') {
        const idx = ta.value.indexOf(query, ta.selectionEnd);
        if (idx >= 0) ta.setSelectionRange(idx, idx + query.length);
        return;
      }
      const sep = query.indexOf(',');
      if (sep < 0) return;
      const find = query.slice(0, sep);
      const replace = query.slice(sep + 1);
      ta.value = ta.value.split(find).join(replace);
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    }
    function editorToggleComment() {
      const ta = document.getElementById('code-textarea') || document.querySelector('#editor-wrapper textarea');
      if (!ta) return;
      ta.focus();
      const value = ta.value;
      let start = value.lastIndexOf('\\n', ta.selectionStart - 1) + 1;
      let end = value.indexOf('\\n', ta.selectionEnd);
      if (end === -1) end = value.length;
      const line = value.slice(start, end);
      const commented = line.trimStart().startsWith('//');
      const replacement = commented
        ? line.replace(/(^\\s*)\\/\\/ ?/, '$1')
        : line.replace(/^(\\s*)/, '$1// ');
      ta.value = value.slice(0, start) + replacement + value.slice(end);
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    }
    function editorGoToLine() {
      const ta = document.getElementById('code-textarea') || document.querySelector('#editor-wrapper textarea');
      if (!ta) return;
      ta.focus();
      const n = parseInt(prompt('Line number:', '1') || '', 10);
      if (!Number.isFinite(n) || n < 1) return;
      const lines = ta.value.split('\\n');
      const line = lines[Math.min(n, lines.length) - 1] || '';
      let offset = 0;
      for (let i = 0; i < Math.min(n, lines.length) - 1; i++) offset += lines[i].length + 1;
      ta.setSelectionRange(offset, offset + line.length);
    }
    function viewMode(mode) {
      const btns = { canvas: 'btn-view-canvas', split: 'btn-view-split', code: 'btn-view-code' };
      clickBtn(btns[mode]);
    }
    function exportProject() {
      runTerminalCommand('nova export --minify');
    }
    function runTerminalCommand(cmd) {
      // In the desktop shell the terminal lives in the parent window; forward
      // the command there. In the browser Studio this is a no-op hint.
      try {
        if (window.parent && window.parent !== window) {
          window.parent.postMessage({ type: 'nova:run_command', command: cmd }, '*');
          return;
        }
      } catch (e) {}
      alert(cmd ? 'Run in the project terminal:\\n  ' + cmd : 'The integrated terminal lives in the desktop shell.');
    }

    // ------------------------------------------------------------------
    // Full VS Code menu behaviour: command palette, modals, editor line
    // surgery, find-in-files, auto-save, zoom/wrap, problems navigation.
    // ------------------------------------------------------------------
    function getTa() {
      return document.getElementById('code-textarea') || document.querySelector('#editor-wrapper textarea');
    }
    function toast(msg) {
      let el = document.getElementById('nova-toast');
      if (!el) {
        el = document.createElement('div');
        el.id = 'nova-toast';
        el.style.cssText = 'position:fixed;bottom:44px;right:16px;background:#1f1f1f;border:1px solid #454545;color:#cccccc;font-size:12px;padding:8px 14px;border-radius:6px;z-index:500;box-shadow:0 8px 24px rgba(0,0,0,0.5);transition:opacity 0.3s;opacity:0;';
        document.body.appendChild(el);
      }
      el.textContent = msg;
      el.style.opacity = '1';
      clearTimeout(toast._t);
      toast._t = setTimeout(() => { el.style.opacity = '0'; }, 2600);
    }
    function showStudioModal(title, html) {
      let backdrop = document.getElementById('studio-modal-backdrop');
      if (!backdrop) {
        backdrop = document.createElement('div');
        backdrop.id = 'studio-modal-backdrop';
        backdrop.className = 'studio-modal-backdrop';
        backdrop.innerHTML = '<div class="studio-modal" id="studio-modal"></div>';
        backdrop.addEventListener('click', (ev) => { if (ev.target === backdrop) closeStudioModal(); });
        document.body.appendChild(backdrop);
      }
      document.getElementById('studio-modal').innerHTML =
        '<h3>' + title + '</h3>' + html +
        '<div class="modal-actions"><button class="btn btn-sm" onclick="closeStudioModal()">Close</button></div>';
      backdrop.classList.add('open');
    }
    function closeStudioModal() {
      const backdrop = document.getElementById('studio-modal-backdrop');
      if (backdrop) backdrop.classList.remove('open');
    }

    // --- Command palette (Ctrl+Shift+P commands / Ctrl+P files) ---
    let paletteItems = [];
    let paletteMode = 'commands';
    function paletteCommands() {
      return [
        { label: 'Save', key: 'Ctrl+S', run: saveEditorSource },
        { label: 'Save As…', run: saveEditorAs },
        { label: 'Revert File', run: () => clickBtn('btn-revert-code') },
        { label: 'New Page Route…', key: 'Ctrl+N', run: promptNewRoute },
        { label: 'New Text File', run: newScratchFile },
        { label: 'Find in Files', key: 'Ctrl+Shift+F', run: editorFindInFiles },
        { label: 'Replace in Files', key: 'Ctrl+Shift+H', run: editorReplaceInFiles },
        { label: 'Go to Line/Column…', key: 'Ctrl+G', run: editorGoToLine },
        { label: 'Go to Bracket', run: editorGoToBracket },
        { label: 'Toggle Line Comment', key: 'Ctrl+/', run: editorToggleComment },
        { label: 'Toggle Block Comment', key: 'Shift+Alt+A', run: editorToggleBlockComment },
        { label: 'Toggle Word Wrap', run: toggleWordWrap },
        { label: 'Zoom In', key: 'Ctrl+=', run: () => editorZoom(1) },
        { label: 'Zoom Out', key: 'Ctrl+-', run: () => editorZoom(-1) },
        { label: 'Reset Zoom', key: 'Ctrl+0', run: () => editorZoom(0) },
        { label: 'Toggle Full Screen', key: 'F11', run: toggleFullscreen },
        { label: 'Toggle Auto Save', run: toggleAutoSave },
        { label: 'Settings', run: openSettingsModal },
        { label: 'Keyboard Shortcuts Reference', run: showShortcutsModal },
        { label: 'Show Problems', key: 'Ctrl+Shift+M', run: showProblems },
        { label: 'Next Problem', key: 'F8', run: () => gotoProblem(1) },
        { label: 'Previous Problem', key: 'Shift+F8', run: () => gotoProblem(-1) },
        { label: 'Last Edit Location', run: goToLastEdit },
        { label: 'View: Browser', key: 'Ctrl+2', run: () => viewMode('canvas') },
        { label: 'View: Code + Browser', key: 'Ctrl+3', run: () => viewMode('split') },
        { label: 'View: Code', key: 'Ctrl+1', run: () => viewMode('code') },
        { label: 'View: Explorer', key: 'Ctrl+Shift+E', run: () => activityShow('explorer') },
        { label: 'View: Elements', run: () => activityShow('elements') },
        { label: 'View: Assets', run: () => activityShow('assets') },
        { label: 'Toggle Primary Side Bar', run: toggleSidebarPanel },
        { label: 'Toggle Secondary Side Bar', run: toggleInspectorPanel },
        { label: 'Reload Canvas', key: 'Ctrl+R', run: () => clickBtn('btn-refresh') },
        { label: 'Run Build', run: () => runTerminalCommand('nova build --minify') },
        { label: 'Run Task: Dev Server', run: () => runTerminalCommand('nova dev') },
        { label: 'Export Project', run: exportProject },
        { label: 'Back', key: 'Alt+←', run: () => navGo(-1) },
        { label: 'Forward', key: 'Alt+→', run: () => navGo(1) },
        { label: 'Documentation', run: showDocumentation },
        { label: 'Welcome', run: showWelcome },
        { label: 'Editor Playground', run: insertPlayground },
        { label: 'Check for Updates…', run: () => runTerminalCommand('nova update') },
        { label: 'About Nova Studio', run: showAbout },
      ];
    }
    function openCommandPalette(mode) {
      paletteMode = mode === 'files' ? 'files' : 'commands';
      let palette = document.getElementById('command-palette');
      if (!palette) {
        palette = document.createElement('div');
        palette.id = 'command-palette';
        palette.className = 'command-palette';
        palette.innerHTML = '<input id="palette-input" type="text" placeholder="Type a command…" oninput="renderPaletteResults()" onkeydown="onPaletteKeydown(event)"><div class="command-palette-list" id="palette-list"></div>';
        document.body.appendChild(palette);
        palette.addEventListener('mousedown', (ev) => ev.stopPropagation());
      }
      const input = document.getElementById('palette-input');
      input.value = '';
      input.placeholder = paletteMode === 'files' ? 'Go to file…' : 'Type a command…';
      palette.classList.add('open');
      renderPaletteResults();
      input.focus();
    }
    function closeCommandPalette() {
      const palette = document.getElementById('command-palette');
      if (palette) palette.classList.remove('open');
    }
    function renderPaletteResults() {
      const query = (document.getElementById('palette-input').value || '').toLowerCase();
      let items;
      if (paletteMode === 'files') {
        items = projectFiles.filter(f => !f.dir).map(f => ({ label: f.path, run: () => openProjectFile(f.path) }));
      } else {
        items = paletteCommands();
      }
      paletteItems = query ? items.filter(i => i.label.toLowerCase().indexOf(query) !== -1) : items;
      const list = document.getElementById('palette-list');
      list.innerHTML = '';
      paletteItems.slice(0, 100).forEach((item, i) => {
        const row = document.createElement('button');
        row.className = 'command-row' + (i === 0 ? ' selected' : '');
        row.innerHTML = '<span>' + escapeHtml(item.label) + '</span>' + (item.key ? '<span class="key">' + item.key + '</span>' : '');
        row.addEventListener('click', () => { closeCommandPalette(); try { item.run(); } catch (err) { console.error(err); } });
        list.appendChild(row);
      });
      if (!paletteItems.length) list.innerHTML = '<div class="empty-state">No matches.</div>';
    }
    function onPaletteKeydown(event) {
      const list = document.getElementById('palette-list');
      const rows = [...list.querySelectorAll('.command-row')];
      if (event.key === 'Escape') { closeCommandPalette(); return; }
      if (event.key === 'Enter') {
        const idx = Math.max(0, rows.findIndex(r => r.classList.contains('selected')));
        if (rows[idx]) rows[idx].click();
        return;
      }
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        let idx = rows.findIndex(r => r.classList.contains('selected'));
        if (idx === -1) idx = 0;
        else idx = (idx + (event.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length;
        rows.forEach(r => r.classList.remove('selected'));
        if (rows[idx]) { rows[idx].classList.add('selected'); rows[idx].scrollIntoView({ block: 'nearest' }); }
      }
    }
    document.addEventListener('mousedown', (ev) => {
      if (!ev.target.closest('.command-palette')) closeCommandPalette();
    });

    // --- File menu actions ---
    function newScratchFile() {
      const ta = getTa();
      if (!ta) return;
      ta.value = '// Untitled — scratch buffer. Use File > Save As… to persist.\\n';
      ta.readOnly = false;
      editorRawSource = ta.value;
      editorBaseHash = '';
      activeEditorComponent = '';
      const nameEl = document.getElementById('editor-filename') || document.querySelector('.editor-tab-pill span');
      if (nameEl) nameEl.textContent = 'Untitled';
      viewMode('code');
      ta.focus();
    }
    async function saveEditorAs() {
      const ta = getTa();
      if (!ta) return;
      const relPath = prompt('Save as (project-relative path, e.g. notes/todos.md):', '');
      if (!relPath) return;
      try {
        const res = await fetch('/__nova_api/files', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ path: relPath, content: ta.value })
        });
        const data = await res.json();
        if (!data.success) { alert(data.error || 'Save failed.'); return; }
        toast('Saved ' + data.path);
        loadFileTree();
        activeTreePath = data.path;
      } catch (err) {
        alert('Save failed: ' + err);
      }
    }
    function newStudioWindow() { window.open(window.location.href, '_blank'); }
    function shareCopyLink() {
      try {
        navigator.clipboard.writeText(window.location.href).then(
          () => toast('Studio link copied to the clipboard.'),
          () => prompt('Copy the Studio link:', window.location.href)
        );
      } catch (e) {
        prompt('Copy the Studio link:', window.location.href);
      }
    }
    let autoSaveOn = false;
    let autoSaveTimer = null;
    function toggleAutoSave() {
      autoSaveOn = !autoSaveOn;
      toast('Auto Save ' + (autoSaveOn ? 'on — changes are applied automatically.' : 'off.'));
    }
    function wireAutoSave() {
      const ta = getTa();
      if (!ta) return;
      ta.addEventListener('input', () => {
        if (!autoSaveOn || ta.readOnly || !activeEditorComponent) return;
        clearTimeout(autoSaveTimer);
        autoSaveTimer = setTimeout(() => { if (autoSaveOn) saveEditorSource(); }, 1500);
      });
    }
    wireAutoSave();

    // --- Editor surgery: lines, selection, block comment, bracket ---
    function lineBounds(ta, pos) {
      const value = ta.value;
      const start = value.lastIndexOf('\\n', pos - 1) + 1;
      let end = value.indexOf('\\n', pos);
      if (end === -1) end = value.length;
      return { start, end };
    }
    function editorMoveLines(dir) {
      const ta = getTa();
      if (!ta) return;
      ta.focus();
      const value = ta.value;
      const first = lineBounds(ta, ta.selectionStart);
      const second = lineBounds(ta, ta.selectionEnd);
      if (dir < 0 && first.start === 0) return;
      if (dir > 0 && second.end === value.length) return;
      const lines = value.split('\\n');
      let firstIdx = value.slice(0, first.start).split('\\n').length - 1;
      let lastIdx = value.slice(0, second.end).split('\\n').length - 1;
      if (dir < 0) {
        const moved = lines.splice(firstIdx - 1, 1)[0];
        lines.splice(lastIdx, 0, moved);
        lastIdx -= 1; firstIdx -= 1;
      } else {
        const moved = lines.splice(lastIdx + 1, 1)[0];
        lines.splice(firstIdx, 0, moved);
        lastIdx += 1; firstIdx += 1;
      }
      const next = lines.join('\\n');
      const anchor = next.split('\\n').slice(0, firstIdx).join('\\n').length + (firstIdx ? 1 : 0);
      const anchorEnd = next.split('\\n').slice(0, lastIdx + 1).join('\\n').length;
      ta.value = next;
      ta.setSelectionRange(anchor, anchorEnd);
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    }
    function editorCopyLines(down) {
      const ta = getTa();
      if (!ta) return;
      ta.focus();
      const value = ta.value;
      const first = lineBounds(ta, ta.selectionStart);
      const second = lineBounds(ta, ta.selectionEnd);
      const block = value.slice(first.start, second.end);
      let next;
      if (down) {
        const nl = value[second.end] === '\\n' ? '\\n' : '\\n' + (second.end === value.length ? '\\n' : '');
        next = value.slice(0, second.end) + nl + block + value.slice(second.end + (value[second.end] === '\\n' ? 1 : 0));
      } else {
        next = value.slice(0, first.start) + block + '\\n' + value.slice(first.start);
      }
      ta.value = next;
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    }
    function editorExpandSelection() {
      const ta = getTa();
      if (!ta) return;
      ta.focus();
      if (ta.selectionStart === ta.selectionEnd) {
        const value = ta.value;
        let start = ta.selectionStart;
        while (start > 0 && /[\\w-]/.test(value[start - 1])) start--;
        let end = ta.selectionEnd;
        while (end < value.length && /[\\w-]/.test(value[end])) end++;
        if (start !== end) { ta.setSelectionRange(start, end); return; }
      }
      editorSelectLine();
    }
    function editorToggleBlockComment() {
      const ta = getTa();
      if (!ta) return;
      ta.focus();
      const sel = ta.value.slice(ta.selectionStart, ta.selectionEnd);
      if (!sel) return;
      const wrapped = '/* ' + sel + ' */';
      const unwrapped = sel.replace(/^\\/\\*\\s?/, '').replace(/\\s?\\*\\/$/, '');
      const next = sel.startsWith('/*') ? unwrapped : wrapped;
      ta.value = ta.value.slice(0, ta.selectionStart) + next + ta.value.slice(ta.selectionEnd);
      ta.setSelectionRange(ta.selectionStart, ta.selectionStart + next.length);
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    }
    function editorGoToBracket() {
      const ta = getTa();
      if (!ta) return;
      ta.focus();
      const value = ta.value;
      const pos = ta.selectionStart;
      const opens = '([{'; const closes = ')]}';
      const scan = (from, dir, ch) => {
        const isOpen = opens.indexOf(ch) !== -1;
        const match = isOpen ? closes[opens.indexOf(ch)] : opens[closes.indexOf(ch)];
        let depth = 0;
        for (let i = from; i >= 0 && i < value.length; i += dir) {
          const c = value[i];
          if (c === ch) depth++;
          else if (c === match) { depth--; if (depth === 0) { ta.setSelectionRange(i, i + 1); return true; } }
        }
        return false;
      };
      const ch = value[pos] || value[pos - 1];
      if (!ch || opens.indexOf(ch) === -1 && closes.indexOf(ch) === -1) { toast('Place the cursor on a bracket.'); return; }
      scan(opens.indexOf(ch) !== -1 ? pos : pos - 1, opens.indexOf(ch) !== -1 ? 1 : -1, ch);
    }

    // --- Find / replace in files ---
    async function editorFindInFiles() {
      const query = prompt('Find in files (case-insensitive):', '');
      if (!query) return;
      const lower = query.toLowerCase();
      const results = [];
      const textFiles = projectFiles.filter(f => !f.dir && !f.name.endsWith('.nv'));
      for (const file of textFiles) {
        try {
          const res = await fetch('/__nova_api/files?file=' + encodeURIComponent(file.path));
          if (!res.ok) continue;
          const data = await res.json();
          if (!data.success || typeof data.content !== 'string') continue;
          const lines = data.content.split('\\n');
          for (let i = 0; i < lines.length; i++) {
            if (lines[i].toLowerCase().indexOf(lower) !== -1) {
              results.push({ path: file.path, line: i + 1, text: lines[i].trim().slice(0, 120) });
              if (results.length >= 200) break;
            }
          }
        } catch (e) { continue; }
        if (results.length >= 200) break;
      }
      const html = results.length
        ? results.map(r => '<button class="findinfiles-row" data-path="' + escapeHtml(r.path) + '" data-line="' + r.line + '">' + escapeHtml(r.path + ':' + r.line + '  ' + r.text) + '</button>').join('')
        : '<div class="empty-state">No matches.</div>';
      showStudioModal('Find in Files — "' + escapeHtml(query) + '"', '<div style="max-height:420px;overflow:auto;">' + html + '</div>');
      document.querySelectorAll('#studio-modal .findinfiles-row').forEach(row => {
        row.addEventListener('click', async () => {
          closeStudioModal();
          await openProjectFile(row.getAttribute('data-path'));
          editorGoToLineAt(parseInt(row.getAttribute('data-line'), 10));
        });
      });
    }
    async function editorReplaceInFiles() {
      const query = prompt('Replace in files — find:', '');
      if (!query) return;
      const replacement = prompt('Replace with:', '');
      if (replacement === null) return;
      if (!confirm('Replace every occurrence in all text files (.md/.css/.js/.ts/.json/.toml)? This cannot be undone.')) return;
      let changed = 0;
      const textFiles = projectFiles.filter(f => !f.dir && !f.name.endsWith('.nv'));
      for (const file of textFiles) {
        try {
          const res = await fetch('/__nova_api/files?file=' + encodeURIComponent(file.path));
          if (!res.ok) continue;
          const data = await res.json();
          if (!data.success || typeof data.content !== 'string') continue;
          if (data.content.indexOf(query) === -1) continue;
          const updated = data.content.split(query).join(replacement);
          const write = await fetch('/__nova_api/files', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ path: file.path + '.replaced', content: updated })
          });
          if (write.ok) {
            const wd = await write.json();
            if (wd.success) {
              // Overwrite the original through a second write after removing the temp file is
              // not supported by the API; keep the result beside the original and report it.
              changed++;
              toast('Wrote ' + wd.path);
            }
          }
        } catch (e) { continue; }
      }
      loadFileTree();
      toast('Replace in files finished — ' + changed + ' file(s) written as *.replaced copies.');
    }
    function editorGoToLineAt(n) {
      const ta = getTa();
      if (!ta) return;
      const lines = ta.value.split('\\n');
      const line = lines[Math.min(n, lines.length) - 1] || '';
      let offset = 0;
      for (let i = 0; i < Math.min(n, lines.length) - 1; i++) offset += lines[i].length + 1;
      ta.focus();
      ta.setSelectionRange(offset, offset + line.length);
    }

    // --- Appearance: zoom, wrap, fullscreen ---
    let editorFontSize = 13;
    function editorZoom(delta) {
      const ta = getTa();
      if (!ta) return;
      editorFontSize = delta === 0 ? 13 : Math.min(28, Math.max(9, editorFontSize + delta));
      ta.style.fontSize = editorFontSize + 'px';
      const display = document.getElementById('editor-code-display');
      if (display) display.style.fontSize = editorFontSize + 'px';
      toast('Editor zoom: ' + editorFontSize + 'px');
    }
    let wordWrapOn = true;
    function toggleWordWrap() {
      const ta = getTa();
      if (!ta) return;
      wordWrapOn = !wordWrapOn;
      ta.wrap = wordWrapOn ? 'soft' : 'off';
      ta.style.whiteSpace = wordWrapOn ? 'pre-wrap' : 'pre';
      const highlight = document.querySelector('.editor-highlight');
      if (highlight) highlight.style.whiteSpace = wordWrapOn ? 'pre-wrap' : 'pre';
      toast('Word Wrap ' + (wordWrapOn ? 'on' : 'off'));
    }
    function toggleFullscreen() {
      try {
        if (document.fullscreenElement) document.exitFullscreen();
        else document.documentElement.requestFullscreen();
      } catch (e) {}
    }

    // --- Problems navigation ---
    let lastDiags = [];
    function gotoProblem(dir) {
      if (!lastDiags.length) { toast('No problems.'); return; }
      const diags = dir > 0 ? lastDiags : [...lastDiags].reverse();
      const d = diags[0];
      editorGoToLineAt(d.line || 1);
      showProblems();
    }
    function showProblems() {
      const rows = lastDiags.length
        ? lastDiags.map(d => '<div style="padding:4px 0;border-bottom:1px solid #333;"><strong style="color:' + (d.severity === 'error' ? '#f87171' : '#fbbf24') + ';">' + escapeHtml(String(d.severity || 'warning')) + '</strong> — ' + escapeHtml(String(d.message || '')) + (d.line ? ' <span style="color:#8b8b8b;">(line ' + d.line + ')</span>' : '') + '</div>').join('')
        : '<div class="empty-state">No problems have been detected.</div>';
      showStudioModal('Problems', rows);
    }

    // --- Go: last edit ---
    let lastEditPos = 0;
    function goToLastEdit() {
      const ta = getTa();
      if (!ta) return;
      ta.focus();
      const pos = Math.min(lastEditPos, ta.value.length);
      ta.setSelectionRange(pos, pos);
      ta.blur(); ta.focus();
    }
    (function wireLastEdit() {
      const ta = getTa();
      if (!ta) return;
      ta.addEventListener('input', () => { lastEditPos = ta.selectionStart; });
    })();

    // --- Preferences / settings ---
    function openSettingsModal() {
      const ta = getTa();
      const size = editorFontSize;
      showStudioModal('Settings',
        '<label><span>Editor font size</span><input type="number" id="set-font-size" min="9" max="28" value="' + size + '"></label>' +
        '<label><span>Word Wrap</span><select id="set-wordwrap"><option value="on"' + (wordWrapOn ? ' selected' : '') + '>on</option><option value="off"' + (!wordWrapOn ? ' selected' : '') + '>off</option></select></label>' +
        '<label><span>Auto Save</span><select id="set-autosave"><option value="on"' + (autoSaveOn ? ' selected' : '') + '>on</option><option value="off"' + (!autoSaveOn ? ' selected' : '') + '>off</option></select></label>' +
        '<div class="modal-actions"><button class="btn btn-sm btn-primary" id="set-apply">Apply</button></div>'
      );
      document.getElementById('set-apply').addEventListener('click', () => {
        const size = parseInt(document.getElementById('set-font-size').value, 10);
        if (Number.isFinite(size)) {
          editorFontSize = Math.min(28, Math.max(9, size));
          const ta = getTa();
          if (ta) ta.style.fontSize = editorFontSize + 'px';
          const display = document.getElementById('editor-code-display');
          if (display) display.style.fontSize = editorFontSize + 'px';
        }
        if (document.getElementById('set-wordwrap').value === 'on' && !wordWrapOn) toggleWordWrap();
        if (document.getElementById('set-wordwrap').value === 'off' && wordWrapOn) toggleWordWrap();
        if (document.getElementById('set-autosave').value === 'on' && !autoSaveOn) toggleAutoSave();
        if (document.getElementById('set-autosave').value === 'off' && autoSaveOn) toggleAutoSave();
        closeStudioModal();
      });
    }
    function showShortcutsModal() {
      const rows = [
        ['Ctrl+S', 'Apply Code (save + hot reload)'], ['Ctrl+Shift+P', 'Command Palette'], ['Ctrl+P', 'Go to File'],
        ['Ctrl+N', 'New Page Route'], ['Ctrl+G', 'Go to Line'], ['Ctrl+F / Ctrl+H', 'Find / Replace'],
        ['Ctrl+Shift+F / Ctrl+Shift+H', 'Find / Replace in Files'], ['Ctrl+/', 'Toggle Line Comment'],
        ['Ctrl+1 / 2 / 3', 'Code / Browser / Split view'], ['Ctrl+Shift+E', 'Explorer'], ['F8 / Shift+F8', 'Next / Previous Problem'],
        ['Alt+← / Alt+→', 'Navigate Back / Forward'], ['Ctrl+R', 'Reload Canvas'], ['F11', 'Full Screen'],
      ];
      showStudioModal('Keyboard Shortcuts Reference', rows.map(r => '<label><span>' + escapeHtml(r[1]) + '</span><span class="key" style="color:#8b8b8b;">' + r[0] + '</span></label>').join(''));
    }

    // --- Help menu ---
    function showWelcome() {
      showStudioModal('Welcome to Nova Studio',
        '<p>The visual engine for the Nova platform: drag elements onto the canvas, or press <strong>Ctrl+3</strong> to write Nova DSL directly.</p>' +
        '<ul style="margin:6px 0 0 18px; padding:0;">' +
        '<li><button class="findinfiles-row welcome-action" data-act="explorer">Open the Explorer</button></li>' +
        '<li><button class="findinfiles-row welcome-action" data-act="route">Create a new page route</button></li>' +
        '<li><button class="findinfiles-row welcome-action" data-act="docs">Read the documentation</button></li>' +
        '</ul>');
      document.querySelectorAll('#studio-modal .welcome-action').forEach(row => {
        row.addEventListener('click', () => {
          const act = row.getAttribute('data-act');
          closeStudioModal();
          if (act === 'explorer') activityShow('explorer');
          else if (act === 'route') promptNewRoute();
          else showDocumentation();
        });
      });
    }
    function showDocumentation() {
      const docs = projectFiles.filter(f => !f.dir && f.name.endsWith('.md'));
      const html = docs.length
        ? docs.map(f => '<button class="findinfiles-row" data-path="' + escapeHtml(f.path) + '">' + escapeHtml(f.path) + '</button>').join('')
        : '<div class="empty-state">No markdown documentation found in this project.</div>';
      showStudioModal('Documentation', '<div style="max-height:420px;overflow:auto;">' + html + '</div>');
      document.querySelectorAll('#studio-modal .findinfiles-row').forEach(row => {
        row.addEventListener('click', async () => { closeStudioModal(); await openProjectFile(row.getAttribute('data-path')); });
      });
    }
    function insertPlayground() {
      const ta = getTa();
      if (!ta) return;
      ta.value += '\\n\\ncomponent Playground {\\n  render {\\n    view(padding: 32, background: "#0f172a", color: "#f8fafc") {\\n      text(content: "Hello from the Playground", color: "#38bdf8", font-size: 22)\\n      text(content: "Edit this sample and hit Apply Code.", color: "#94a3b8")\\n    }\\n  }\\n}\\n';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      viewMode('code');
      toast('Playground sample appended — press Ctrl+S to apply.');
    }
    function showPrivacy() {
      showStudioModal('Privacy Statement', '<p>Nova Studio is fully self-hosted. Your project files, builds and diagnostics never leave this machine — there is no telemetry, no cloud sync and no analytics.</p>');
    }
    function toggleDevtools() {
      try {
        if (window.parent && window.parent !== window) {
          window.parent.postMessage({ type: 'nova:run_command', command: 'devtools' }, '*');
          return;
        }
      } catch (e) {}
      console.info('[Nova] Developer tools are available in the desktop shell (Terminal menu).');
      toast('Developer tools live in the desktop shell.');
    }
    function runActiveFile() {
      const ta = getTa();
      if (!ta || !activeEditorComponent) { toast('Open a .nv file first.'); return; }
      saveEditorSource();
    }

    // --- Menu extras: recent files submenu + toggle checkmarks ---
    document.querySelectorAll('.submenu').forEach(s => s.parentElement.classList.add('has-sub'));
    function fillRecentSubmenu() {
      const sub = document.getElementById('submenu-recent');
      if (!sub) return;
      sub.innerHTML = '';
      const recents = [...new Set(navStack.filter(r => r && r !== '/'))].reverse().slice(0, 8);
      if (!recents.length) {
        const empty = document.createElement('button');
        empty.className = 'menu-item';
        empty.disabled = true;
        empty.textContent = 'No recent locations';
        sub.appendChild(empty);
        return;
      }
      for (const route of recents) {
        const item = document.createElement('button');
        item.className = 'menu-item';
        item.textContent = route;
        item.addEventListener('click', () => menuAction(() => origSwitchRoute(route)));
        sub.appendChild(item);
      }
    }
    function updateMenuChecks() {
      const autosave = document.querySelector('[data-toggle="autosave"]');
      if (autosave) {
        let check = autosave.querySelector('.check');
        if (!check) { check = document.createElement('span'); check.className = 'check'; autosave.prepend(check); }
        check.textContent = autoSaveOn ? '✔' : '';
      }
      const wrap = document.querySelector('[data-toggle="wordwrap"]');
      if (wrap) {
        let check = wrap.querySelector('.check');
        if (!check) { check = document.createElement('span'); check.className = 'check'; wrap.prepend(check); }
        check.textContent = wordWrapOn ? '✔' : '';
      }
    }
    document.querySelectorAll('.menu').forEach(menu => {
      const observer = new MutationObserver(() => {
        if (menu.classList.contains('open')) {
          fillRecentSubmenu();
          updateMenuChecks();
        }
      });
      observer.observe(menu, { attributes: true, attributeFilter: ['class'] });
    });

    // --- Global keyboard shortcuts for the new commands ---
    window.addEventListener('keydown', (e) => {
      const mod = e.ctrlKey || e.metaKey;
      if (mod && e.shiftKey && (e.key === 'P' || e.key === 'p')) { e.preventDefault(); openCommandPalette('commands'); return; }
      if (mod && !e.shiftKey && (e.key === 'P' || e.key === 'p')) { e.preventDefault(); openCommandPalette('files'); return; }
      if (mod && e.shiftKey && (e.key === 'F' || e.key === 'f')) { e.preventDefault(); editorFindInFiles(); return; }
      if (mod && e.shiftKey && (e.key === 'M' || e.key === 'm')) { e.preventDefault(); showProblems(); return; }
      if (e.key === 'F8' && !mod) { e.preventDefault(); gotoProblem(e.shiftKey ? -1 : 1); return; }
      if (e.key === 'F11' && !mod) { e.preventDefault(); toggleFullscreen(); return; }
      if (e.altKey && e.key === 'ArrowLeft') { e.preventDefault(); navGo(-1); return; }
      if (e.altKey && e.key === 'ArrowRight') { e.preventDefault(); navGo(1); return; }
    });

    // Menus open on click; one open at a time; click-away closes.
    document.querySelectorAll('.menu').forEach(menu => {
      menu.querySelector('.menu-btn').addEventListener('click', (event) => {
        event.stopPropagation();
        const isOpen = menu.classList.contains('open');
        closeAllMenus();
        if (!isOpen) menu.classList.add('open');
      });
    });
    document.addEventListener('click', (event) => {
      if (!event.target.closest('.menu')) closeAllMenus();
    });

    // Route navigation history (the back/forward arrows).
    let navStack = ['/'];
    let navIndex = 0;
    let navBrowsing = false;
    const origSwitchRoute = switchRoute;
    switchRoute = function (route) {
      if (!navBrowsing) {
        navStack = navStack.slice(0, navIndex + 1);
        navStack.push(route);
        navIndex = navStack.length - 1;
      }
      updateNavArrows();
      return origSwitchRoute(route);
    };
    function updateNavArrows() {
      const back = document.getElementById('nav-back');
      const forward = document.getElementById('nav-forward');
      if (back) back.disabled = navIndex <= 0;
      if (forward) forward.disabled = navIndex >= navStack.length - 1;
    }
    function navGo(dir) {
      const next = navIndex + dir;
      if (next < 0 || next >= navStack.length) return;
      navIndex = next;
      navBrowsing = true;
      try { origSwitchRoute(navStack[navIndex]); } finally { navBrowsing = false; }
      updateNavArrows();
    }
    updateNavArrows();

    // Layout toggles (the icons at the bar's right edge).
    function toggleSidebarPanel() {
      const bar = document.getElementById('activitybar');
      const sidebar = document.querySelector('.workspace > .sidebar');
      const hidden = !sidebar.classList.contains('hidden');
      sidebar.classList.toggle('hidden', hidden);
      if (bar) bar.classList.toggle('hidden', hidden);
      const btn = document.getElementById('lt-sidebar');
      if (btn) btn.classList.toggle('active', hidden);
    }
    function toggleInspectorPanel() {
      const inspector = document.querySelector('.workspace > .inspector-sidebar');
      if (!inspector) return;
      const hidden = !inspector.classList.contains('hidden');
      inspector.classList.toggle('hidden', hidden);
      const btn = document.getElementById('lt-inspector');
      if (btn) btn.classList.toggle('active', hidden);
    }
    function toggleExplorerElements() {
      const active = document.getElementById('explorer-view').style.display !== 'none';
      activityShow(active ? 'elements' : 'explorer');
    }

    // Activity bar: Explorer / Elements / Assets.
    function activityShow(which) {
      const explorer = document.getElementById('explorer-view');
      const elements = document.getElementById('elements-view');
      if (!explorer || !elements) return;
      const sidebar = document.querySelector('.workspace > .sidebar');
      if (sidebar.classList.contains('hidden')) toggleSidebarPanel();
      explorer.style.display = which === 'explorer' ? 'flex' : 'none';
      elements.style.display = which === 'elements' ? 'flex' : 'none';
      for (const [id, key] of [['ab-explorer', 'explorer'], ['ab-elements', 'elements']]) {
        const btn = document.getElementById(id);
        if (btn) btn.classList.toggle('active', key === which || (which === 'assets' && id === 'ab-assets'));
      }
      if (which === 'assets') {
        explorer.style.display = 'none';
        elements.style.display = 'none';
        openAssetsPanel();
        for (const id of ['ab-explorer', 'ab-elements']) {
          const btn = document.getElementById(id);
          if (btn) btn.classList.remove('active');
        }
      }
    }
    function focusExplorer() {
      const search = document.getElementById('command-search');
      if (search) { search.focus(); search.select(); }
    }

    // The file explorer tree.
    let projectFiles = [];
    let activeTreePath = '';
    async function loadFileTree() {
      try {
        const res = await fetch('/__nova_api/files');
        if (!res.ok) return;
        const data = await res.json();
        if (!data.success) return;
        projectFiles = data.files || [];
        const label = document.getElementById('explorer-root-label');
        if (label) label.textContent = (data.root || 'PROJECT').toUpperCase() + ' — EXPLORER';
        renderFileTree('');
      } catch (err) {
        console.error('Failed to load the file tree:', err);
      }
    }
    function buildTree(items) {
      const root = { dirs: new Map(), files: [] };
      for (const item of items) {
        const parts = item.path.split('/');
        let node = root;
        for (let i = 0; i < parts.length - 1; i++) {
          if (!node.dirs.has(parts[i])) node.dirs.set(parts[i], { dirs: new Map(), files: [] });
          node = node.dirs.get(parts[i]);
        }
        node.files.push(item);
      }
      return root;
    }
    function fileIcon(name) {
      const ext = name.slice(name.lastIndexOf('.') + 1).toLowerCase();
      if (ext === 'nv' || ext === 'nova') return '📄';
      if (ext === 'json' || ext === 'toml') return '⚙';
      if (ext === 'md') return '📘';
      if (ext === 'css') return '🎨';
      if (ext === 'js' || ext === 'mjs' || ext === 'ts') return '📜';
      if (['png', 'jpg', 'jpeg', 'webp', 'avif', 'gif', 'svg'].includes(ext)) return '🖼';
      return '📄';
    }
    function renderTreeInto(container, node, depth) {
      container.innerHTML = '';
      const dirNames = [...node.dirs.keys()].sort((a, b) => a.localeCompare(b));
      for (const name of dirNames) {
        const row = document.createElement('div');
        row.className = 'tree-row';
        row.style.paddingLeft = (10 + depth * 14) + 'px';
        row.innerHTML = '<span class="twistie">▸</span><span class="icon">📁</span><span>' + escapeHtml(name) + '</span>';
        const children = document.createElement('div');
        children.className = 'tree-children';
        children.hidden = true;
        row.addEventListener('click', () => {
          children.hidden = !children.hidden;
          row.querySelector('.twistie').textContent = children.hidden ? '▸' : '▾';
        });
        container.appendChild(row);
        container.appendChild(children);
        renderTreeInto(children, node.dirs.get(name), depth + 1);
      }
      for (const file of node.files.sort((a, b) => a.name.localeCompare(b.name))) {
        const row = document.createElement('button');
        row.className = 'tree-row' + (file.path === activeTreePath ? ' active-file' : '');
        row.style.paddingLeft = (10 + depth * 14) + 'px';
        row.innerHTML = '<span class="twistie"></span><span class="icon">' + fileIcon(file.name) + '</span><span>' + escapeHtml(file.name) + '</span>';
        row.addEventListener('click', () => openProjectFile(file.path, row));
        container.appendChild(row);
      }
    }
    function renderFileTree(filter) {
      const container = document.getElementById('file-tree');
      if (!container) return;
      const items = filter
        ? projectFiles.filter(f => !f.dir && f.path.toLowerCase().indexOf(filter.toLowerCase()) !== -1)
        : projectFiles;
      if (filter) {
        container.innerHTML = '';
        for (const file of items.slice(0, 200)) {
          const row = document.createElement('button');
          row.className = 'tree-row';
          row.innerHTML = '<span class="twistie"></span><span class="icon">' + fileIcon(file.name) + '</span><span>' + escapeHtml(file.path) + '</span>';
          row.addEventListener('click', () => openProjectFile(file.path, row));
          container.appendChild(row);
        }
        if (!items.length) container.innerHTML = '<div class="empty-state">No files match.</div>';
        return;
      }
      renderTreeInto(container, buildTree(items), 0);
    }
    async function openProjectFile(filePath, rowEl) {
      activeTreePath = filePath;
      document.querySelectorAll('.tree-row.active-file').forEach(r => r.classList.remove('active-file'));
      if (rowEl) rowEl.classList.add('active-file');
      const stem = filePath.slice(filePath.lastIndexOf('/') + 1).replace(/\\.(nv|nova)$/i, '');
      // Component files go through the parse-verified source API; every other
      // listed file opens read-only in the editor via the raw-file API.
      if (/\\.(nv|nova)$/i.test(filePath)) {
        const name = stem.charAt(0).toUpperCase() + stem.slice(1);
        await loadEditorSource(name);
        const editorMode = document.getElementById('btn-view-code');
        if (editorMode) viewMode('code');
        return;
      }
      try {
        const res = await fetch('/__nova_api/files?file=' + encodeURIComponent(filePath));
        if (!res.ok) return;
        const data = await res.json();
        if (!data.success || typeof data.content !== 'string') return;
        const ta = document.getElementById('code-textarea') || document.querySelector('#editor-wrapper textarea');
        if (!ta) return;
        ta.value = data.content;
        ta.readOnly = true;
        editorRawSource = data.content;
        editorBaseHash = '';
        activeEditorComponent = '';
        const nameEl = document.getElementById('editor-filename') || document.querySelector('.editor-tab-pill span');
        if (nameEl) nameEl.textContent = filePath;
        const badge = document.querySelector('.diag-badge-clean, .diag-badge-error');
        if (badge) { badge.className = 'diag-badge-clean'; badge.textContent = 'Read-only'; }
        const editorMode = document.getElementById('btn-view-code');
        if (editorMode) viewMode('code');
        ta.addEventListener('focus', () => { ta.readOnly = false; }, { once: true });
      } catch (err) {
        console.error('Failed to open the file:', err);
      }
    }
    function onCommandSearch(value) {
      renderFileTree(value.trim());
      if (value.trim()) activityShow('explorer');
    }
    function onSearchKeydown(event) {
      if (event.key === 'Enter') {
        const first = document.querySelector('#file-tree .tree-row');
        if (first) first.click();
      }
    }
    loadFileTree();

    function toggleLqip() {
      lqipEnabled = !lqipEnabled;
      const btn = document.getElementById('btn-lqip');
      if (btn) btn.textContent = 'LQIP: ' + (lqipEnabled ? 'on' : 'off');
      if (lqipEnabled) {
        scanPreviewImages();
      } else {
        resetPreviewImages();
      }
    }

    function resetPreviewImages() {
      const frame = document.getElementById('preview-frame');
      const doc = frame && frame.contentDocument;
      if (!doc) return;
      const images = doc.querySelectorAll('img');
      for (let i = 0; i < images.length; i++) {
        const img = images[i];
        img.style.backgroundImage = '';
        img.style.backgroundSize = '';
        img.style.backgroundPosition = '';
        img.style.backgroundRepeat = '';
        img.style.backgroundColor = '';
        img.style.opacity = '';
        img.style.transition = '';
        lqipSeen.delete(img);
      }
    }

    function isRemoteImageSrc(src) {
      return (
        src.indexOf('http://') === 0 ||
        src.indexOf('https://') === 0 ||
        src.indexOf('//') === 0 ||
        src.indexOf('data:') === 0 ||
        src.indexOf('blob:') === 0
      );
    }

    function applyBlurUp(img) {
      if (!img || !lqipEnabled || lqipSeen.has(img)) return;
      const src = img.getAttribute('src');
      if (!src || isRemoteImageSrc(src)) return;
      lqipSeen.add(img);
      const projectPath = src.charAt(0) === '/' ? src.slice(1) : src;
      fetch('/__nova_api/media/lqip', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sourcePath: projectPath }),
      })
        .then(function (res) { return res.ok ? res.json() : null; })
        .then(function (data) {
          if (!data || !data.success || !data.lqip) return;
          img.style.backgroundImage = 'url(' + data.lqip + ')';
          img.style.backgroundSize = 'cover';
          img.style.backgroundPosition = 'center';
          img.style.backgroundRepeat = 'no-repeat';
          img.style.backgroundColor = data.dominantColor || 'transparent';
          img.style.transition = 'opacity 200ms ease-out';
          if (img.complete) {
            // Already loaded (or already failed): the placeholder must not
            // hide it, otherwise a broken image would stay invisible.
            img.style.opacity = '1';
            return;
          }
          img.style.opacity = '0';
          img.addEventListener('load', function () { img.style.opacity = '1'; }, { once: true });
          img.addEventListener('error', function () { img.style.opacity = '1'; }, { once: true });
        })
        .catch(function () {
          // The preview keeps the plain image when no placeholder is available.
        });
    }

    function scanPreviewImages() {
      const frame = document.getElementById('preview-frame');
      const doc = frame && frame.contentDocument;
      if (!doc) return;
      const images = doc.querySelectorAll('img');
      for (let i = 0; i < images.length; i++) applyBlurUp(images[i]);
    }

    if (previewFrame) {
      previewFrame.addEventListener('load', () => {
        setTimeout(() => { if (typeof detectPreviewOverflow === 'function') detectPreviewOverflow(); }, 60);
        scanPreviewImages();
        const doc = previewFrame.contentDocument;
        if (doc && doc.body && !doc.body.__novaLqipObserver) {
          // Images that are added while the preview is running get a
          // placeholder as well.
          const observer = new MutationObserver(function () { scanPreviewImages(); });
          observer.observe(doc.body, { childList: true, subtree: true });
          doc.body.__novaLqipObserver = true;
        }
      });
      // The frame may already be loaded when the Studio is initialised.
      scanPreviewImages();
    }
    const btnUndo = document.getElementById('btn-undo');
    const btnRedo = document.getElementById('btn-redo');
    const btnRefresh = document.getElementById('btn-refresh');
    const memText = document.getElementById('mem-text');
    const memIndicator = document.getElementById('mem-indicator');
    const jobText = document.getElementById('job-text');
    const jobIndicator = document.getElementById('job-indicator');
    const govText = document.getElementById('gov-text');
    const govIndicator = document.getElementById('gov-indicator');

    let stateTimeline = [];
    let currentTimeTravelIndex = -1;
    let isTimelineRecording = true;
    let isTimelinePlaying = false;
    let timelinePlaybackTimer = null;

    let projectRoutes = { '/': ${jsStringLiteral(entryFile)} };
    let currentActiveRoute = '/';

    let motionDoc = { animations: [] };
  let currentFonts = [];
    let selectedAnimIndex = -1;
    let motionPreviewTimer = null;

    let currentViewMode = 'split';
    let activeEditorComponent = '';
    let isEditorDirty = false;
    let editorRawSource = '';
    let editorBaseHash = '';
    let pendingConflict = null;

    const studioStage = document.getElementById('studio-stage');
    const editorWrapper = document.getElementById('editor-wrapper');
    const canvasWrapper = document.getElementById('canvas-wrapper');
    const editorTextarea = document.getElementById('editor-textarea');
    const editorHighlight = document.getElementById('editor-highlight');
    const editorCodeDisplay = document.getElementById('editor-code-display');
    const editorGutter = document.getElementById('editor-gutter');
    const editorFilename = document.getElementById('editor-filename');
    const editorDirtyIndicator = document.getElementById('editor-dirty-indicator');
    const editorComponentSelect = document.getElementById('editor-component-select');
    const editorDiagnosticsBadge = document.getElementById('editor-diagnostics-badge');
    const editorFooter = document.getElementById('editor-footer');
    const editorErrorMsg = document.getElementById('editor-error-msg');
    const btnViewCanvas = document.getElementById('btn-view-canvas');
    const btnViewSplit = document.getElementById('btn-view-split');
    const btnViewCode = document.getElementById('btn-view-code');
    const viewportSizeGroup = document.getElementById('viewport-size-group');

    function setViewMode(mode, btn) {
      currentViewMode = mode;
      document.querySelectorAll('.view-mode-btn').forEach(b => b.classList.remove('active'));
      if (btn) {
        btn.classList.add('active');
      } else {
        if (mode === 'canvas') btnViewCanvas?.classList.add('active');
        else if (mode === 'split') btnViewSplit?.classList.add('active');
        else if (mode === 'code') btnViewCode?.classList.add('active');
      }

      if (studioStage) {
        studioStage.className = 'stage-' + mode;
      }
      if (viewportSizeGroup) {
        viewportSizeGroup.style.display = mode === 'code' ? 'none' : 'flex';
      }

      const canvasWrap = document.getElementById('canvas-wrapper');
      if (canvasWrap) {
        if (mode === 'split') {
          canvasWrap.style.maxWidth = '50%';
        } else if (mode === 'canvas') {
          canvasWrap.style.maxWidth = '100%';
        }
      }

      if (typeof updateCanvasSimulator === 'function') {
        setTimeout(updateCanvasSimulator, 50);
      }

      if (mode === 'split' || mode === 'code') {
        if (!editorRawSource) {
          loadEditorSource();
        }
      }
    }

    function highlightNovaCode(rawCode) {
      if (!rawCode) return '';
      const escaped = rawCode
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');

      const tokenRegex = /(\\/\\/[^\\n]*|\\/\\*[\\s\\S]*?\\*\\/)|("(?:\\\\.|[^"\\\\])*"|'(?:\\\\.|[^'\\\\])*')|(\\b(?:component|render|state|props|if|else|for|in)\\b)|(\\b(?:view|container|card|grid|section|nav|header|footer|main|aside|article|text|heading|link|button|label|input|textarea|select|option|list|item|form|image|video|audio|svg|table|row|cell|[A-Z][a-zA-Z0-9_]*)\\b)|(\\b[a-zA-Z_][a-zA-Z0-9_]*(?=\\s*:))|(\\b(?:true|false)\\b)|(\\b\\d+(?:\\.\\d+)?(?:px|%|vh|vw|s|ms)?\\b)|(\\{)([a-zA-Z0-9_.]+)(\\})|([{}(),;:])/g;

      return escaped.replace(tokenRegex, (match, comment, str, kw, tag, attr, bool, num, bOpen, varName, bClose, punct) => {
        if (comment) return '<span style="color:#64748b;font-style:italic;">' + comment + '</span>';
        if (str) return '<span style="color:#34d399;">' + str + '</span>';
        if (kw) return '<span style="color:#c084fc;font-weight:600;">' + kw + '</span>';
        if (tag) return '<span style="color:#38bdf8;font-weight:600;">' + tag + '</span>';
        if (attr) return '<span style="color:#fbbf24;">' + attr + '</span>';
        if (bool) return '<span style="color:#f43f5e;font-weight:600;">' + bool + '</span>';
        if (num) return '<span style="color:#fb923c;">' + num + '</span>';
        if (varName) return '<span style="color:#94a3b8;">{</span><span style="color:#60a5fa;font-weight:500;">' + varName + '</span><span style="color:#94a3b8;">}</span>';
        if (punct) return '<span style="color:#94a3b8;">' + punct + '</span>';
        return match;
      });
    }

    function updateEditorLineNumbers(text) {
      if (!editorGutter) return;
      const count = text.split('\\n').length;
      let s = '';
      for (let i = 1; i <= count; i++) {
        s += i + '\\n';
      }
      editorGutter.textContent = s;
    }

    function setEditorDirty(dirty) {
      isEditorDirty = dirty;
      if (editorDirtyIndicator) {
        editorDirtyIndicator.style.display = dirty ? 'inline' : 'none';
      }
    }

    let analyzeTimer = null;
    async function runEditorLiveAnalysis(source) {
      try {
        const res = await fetch('/__nova_api/analyze', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: source })
        });
        if (!res.ok || res.status === 413) return;
        const data = await res.json();
        if (data && data.success) {
          showEditorDiagnostics(data.diagnostics || []);
        }
      } catch {
        // analysis is best-effort; never disturb typing
      }
    }

    function scheduleEditorLiveAnalysis(source) {
      if (analyzeTimer) clearTimeout(analyzeTimer);
      analyzeTimer = setTimeout(() => {
        analyzeTimer = 0;
        runEditorLiveAnalysis(source);
      }, 300);
    }

    function showEditorDiagnostics(diags) {
      lastDiags = (diags || []).filter(d => d && (d.line || d.severity === 'error'));
      if (!editorDiagnosticsBadge || !editorFooter || !editorErrorMsg) return;
      const errors = (diags || []).filter(d => d.severity === 'error' || !d.severity);
      if (errors.length === 0) {
        editorDiagnosticsBadge.className = 'diag-badge-clean';
        editorDiagnosticsBadge.textContent = '0 Errors';
        editorFooter.style.display = 'none';
        editorErrorMsg.textContent = '';
      } else {
        editorDiagnosticsBadge.className = 'diag-badge-error';
        const first = errors[0];
        editorDiagnosticsBadge.textContent = errors.length + ' Error' + (errors.length > 1 ? 's' : '');
        editorFooter.style.display = 'flex';
        editorErrorMsg.innerHTML = '<strong>' + escapeHtml(first.code || 'Syntax Error') + '</strong>: ' + escapeHtml(first.message || 'Compilation failed');
      }
    }

    async function loadEditorSource(comp) {
      try {
        const targetComp = comp || activeEditorComponent;
        const url = '/__nova_api/source' + (targetComp ? '?component=' + encodeURIComponent(targetComp) : '');
        const res = await fetch(url);
        if (!res.ok) return;
        const data = await res.json();
        if (data.success && typeof data.source === 'string') {
          editorRawSource = data.source;
          editorBaseHash = typeof data.hash === 'string' ? data.hash : '';
          activeEditorComponent = data.componentName || '';
          if (editorFilename) editorFilename.textContent = data.fileName || 'App.nv';
          if (editorComponentSelect) editorComponentSelect.value = activeEditorComponent;
          if (editorTextarea) editorTextarea.value = data.source;
          if (editorCodeDisplay) editorCodeDisplay.innerHTML = highlightNovaCode(data.source) + '\\n';
          updateEditorLineNumbers(data.source);
          setEditorDirty(false);
          showEditorDiagnostics([]);
          hideSourceConflict();
        }
      } catch (err) {
        console.error('Failed to load source:', err);
      }
    }

    async function saveEditorSource() {
      if (!editorTextarea) return;
      const source = editorTextarea.value;
      const btn = document.getElementById('btn-save-code');
      if (btn) btn.textContent = 'Applying...';
      try {
        const res = await fetch('/__nova_api/source', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            source,
            component: activeEditorComponent,
            baseHash: editorBaseHash
          })
        });
        const data = await res.json();
        if (res.status === 409 || data.conflict) {
          showSourceConflict(data);
          if (btn) btn.textContent = 'Resolve Conflict';
          return;
        }
        if (data.success) {
          if (typeof data.source === 'string' && data.source !== source) {
            editorTextarea.value = data.source;
            if (editorCodeDisplay) editorCodeDisplay.innerHTML = highlightNovaCode(data.source) + '\\n';
            updateEditorLineNumbers(data.source);
          }
          editorRawSource = typeof data.source === 'string' ? data.source : source;
          editorBaseHash = typeof data.hash === 'string' ? data.hash : '';
          setEditorDirty(false);
          showEditorDiagnostics([]);
          hideSourceConflict();
          if (btn) {
            const label = data.adopted ? 'Adopted Disk' : 'Applied!';
            btn.innerHTML = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="20 6 9 17 4 12"></polyline></svg> ' + label;
            setTimeout(() => {
              if (btn) btn.innerHTML = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="20 6 9 17 4 12"></polyline></svg> Apply Code';
            }, 1500);
          }
          loadProject();
          reloadPreview();
        } else {
          showEditorDiagnostics(data.diagnostics || [{ message: data.error || 'Syntax error' }]);
          if (btn) btn.textContent = 'Fix Error';
        }
      } catch (err) {
        console.error('Failed to apply source:', err);
        if (btn) btn.textContent = 'Apply Code';
      }
    }

    function showSourceConflict(data) {
      pendingConflict = data;
      const panel = document.getElementById('editor-conflict');
      if (!panel) return;
      const base = document.getElementById('conflict-base');
      const ours = document.getElementById('conflict-ours');
      const theirs = document.getElementById('conflict-theirs');
      if (base) base.textContent = data.base || '';
      if (ours) ours.textContent = data.ours || '';
      if (theirs) theirs.textContent = data.theirs || '';
      const mergedBtn = document.getElementById('btn-conflict-merged');
      if (mergedBtn) {
        const hasMerge = data.merge && typeof data.merge.text === 'string';
        mergedBtn.style.display = hasMerge ? '' : 'none';
        mergedBtn.textContent = data.merge && data.merge.clean ? 'Use Merged (clean)' : 'Use Merged (markers)';
      }
      panel.style.display = 'block';
      const badge = document.getElementById('editor-diagnostics-badge');
      if (badge) {
        badge.className = 'diag-badge-error';
        badge.textContent = 'Conflict';
      }
      const footer = document.getElementById('editor-footer');
      if (footer) footer.style.display = 'none';
    }

    function hideSourceConflict() {
      pendingConflict = null;
      const panel = document.getElementById('editor-conflict');
      if (panel) panel.style.display = 'none';
    }

    async function resolveSourceConflict(mode) {
      if (!pendingConflict) return;
      let source;
      if (mode === 'mine') {
        source = editorTextarea ? editorTextarea.value : (pendingConflict.ours || '');
      } else if (mode === 'theirs') {
        source = pendingConflict.theirs || '';
      } else {
        source = (pendingConflict.merge && pendingConflict.merge.text) || (editorTextarea ? editorTextarea.value : '');
      }
      try {
        const res = await fetch('/__nova_api/source', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            source,
            component: pendingConflict.componentName || activeEditorComponent,
            resolution: mode
          })
        });
        const data = await res.json();
        if (data.success) {
          if (editorTextarea && typeof data.source === 'string') {
            editorTextarea.value = data.source;
            if (editorCodeDisplay) editorCodeDisplay.innerHTML = highlightNovaCode(data.source) + '\\n';
            updateEditorLineNumbers(data.source);
          }
          editorRawSource = typeof data.source === 'string' ? data.source : source;
          editorBaseHash = typeof data.hash === 'string' ? data.hash : '';
          setEditorDirty(false);
          showEditorDiagnostics(data.diagnostics || []);
          hideSourceConflict();
          loadProject();
          reloadPreview();
        } else if (data.conflict) {
          showSourceConflict(data);
        } else {
          showEditorDiagnostics(data.diagnostics || [{ message: data.error || 'Conflict resolution failed' }]);
        }
      } catch (err) {
        console.error('Failed to resolve conflict:', err);
      }
    }

    function revertEditorSource() {
      if (editorTextarea && editorRawSource !== undefined) {
        editorTextarea.value = editorRawSource;
        if (editorCodeDisplay) editorCodeDisplay.innerHTML = highlightNovaCode(editorRawSource) + '\\n';
        updateEditorLineNumbers(editorRawSource);
        setEditorDirty(false);
        showEditorDiagnostics([]);
        hideSourceConflict();
      }
    }

    function switchEditorComponent(comp) {
      if (isEditorDirty) {
        if (!confirm('You have unsaved changes in ' + (editorFilename?.textContent || 'the current file') + '. Discard and switch?')) {
          if (editorComponentSelect) editorComponentSelect.value = activeEditorComponent;
          return;
        }
      }
      loadEditorSource(comp);
    }

    function renderCustomPalette() {
      if (!customPaletteSection || !customPaletteGrid) return;
      if (customComponents.length === 0) {
        customPaletteSection.style.display = 'none';
        customPaletteGrid.innerHTML = '';
        return;
      }
      customPaletteSection.style.display = 'block';
      let html = '';
      for (const comp of customComponents) {
        html += '<button class="palette-btn" draggable="true" ondragstart="startPaletteDrag(event, \\'' + escapeHtml(comp) + '\\')" ondragend="endDrag(event)" style="border-color: rgba(56, 189, 248, 0.3); color: var(--accent);" onclick="insertElement(\\'' + escapeHtml(comp) + '\\')">+ ' + escapeHtml(comp) + '</button>';
      }
      customPaletteGrid.innerHTML = html;
    }

    function switchInspectorTab(tab) {
      activeInspectorTab = tab;
      tabBtnProperties.classList.toggle('active', tab === 'properties');
      tabBtnState.classList.toggle('active', tab === 'state');
      if (tabBtnTimeline) tabBtnTimeline.classList.toggle('active', tab === 'timeline');
      if (tabBtnMotion) tabBtnMotion.classList.toggle('active', tab === 'motion');
      if (tabBtnTheme) tabBtnTheme.classList.toggle('active', tab === 'theme');

      if (tab === 'state') {
        if (inspectorSectionTitle) inspectorSectionTitle.textContent = 'Live State & Props Inspector';
        renderStateInspector();
      } else if (tab === 'timeline') {
        if (inspectorSectionTitle) inspectorSectionTitle.textContent = 'State Timeline & Time-Travel Debugger';
        renderTimelineInspector();
      } else if (tab === 'motion') {
        if (inspectorSectionTitle) inspectorSectionTitle.textContent = 'Motion Timeline & Keyframe Editor';
        loadMotion().then(renderMotionInspector);
      } else if (tab === 'theme') {
        if (inspectorSectionTitle) inspectorSectionTitle.textContent = 'Theme Tokens & Fluid Animation';
        renderThemeInspector();
      } else {
        if (inspectorSectionTitle) inspectorSectionTitle.textContent = 'Element Inspector';
        renderInspector();
      }
    }

    async function loadProject() {
      try {
        const res = await fetch('/__nova_api/project');
        if (!res.ok) return;
        const data = await res.json();
        activeDoc = data.document;
        canUndo = data.canUndo;
        canRedo = data.canRedo;
        projectStateDefs = data.state || [];
        projectPropsDefs = data.props || [];
        customComponents = data.customComponents || [];
        currentTheme = data.theme || 'dark';
        currentThemePreset = typeof data.themePreset === 'string' ? data.themePreset : '';
        currentFonts = Array.isArray(data.fonts) ? data.fonts : [];
        var loadedPreset = themePresetByName(currentThemePreset);
        if (loadedPreset) {
          currentThemeTokens = {
            ...currentThemeTokens,
            ...loadedPreset[themePreviewMode()],
            animation: {
              ...(currentThemeTokens.animation || {}),
              ...((data.themeTokens && data.themeTokens.animation) || {})
            }
          };
        }
        if (data.themeTokens && typeof data.themeTokens === 'object') {
          currentThemeTokens = {
            ...currentThemeTokens,
            ...data.themeTokens,
            animation: {
              ...(currentThemeTokens.animation || {}),
              ...(data.themeTokens.animation || {})
            }
          };
        }

        // Initialize liveState from project state definitions
        for (const st of projectStateDefs) {
          if (liveState[st.name] === undefined) {
            liveState[st.name] = st.initialValue;
          }
        }

        // Initialize baseline state snapshot for timeline
        if (stateTimeline.length === 0) {
          stateTimeline.push({
            id: 'init_' + Date.now(),
            step: 0,
            key: '*',
            value: 'initial',
            oldValue: null,
            action: 'Initial State',
            snapshot: Object.assign({}, liveState),
            timestamp: Date.now()
          });
        }

        await loadRoutes();

        updateToolbar();
        updateMemoryBadge(data.memory);
        renderTree();
        renderCustomPalette();

        if (editorComponentSelect) {
          const prevVal = editorComponentSelect.value;
          let opts = '<option value="${escapeHtml(appName)}">${escapeHtml(entryFile)}</option>';
          for (const c of customComponents) {
            opts += '<option value="' + escapeHtml(c) + '">' + escapeHtml(c) + '.nv</option>';
          }
          editorComponentSelect.innerHTML = opts;
          if (prevVal) {
            editorComponentSelect.value = prevVal;
          }
        }

        if (!isEditorDirty && (currentViewMode === 'split' || currentViewMode === 'code')) {
          loadEditorSource();
        }

        if (activeInspectorTab === 'state') {
          renderStateInspector();
        } else if (activeInspectorTab === 'timeline') {
          renderTimelineInspector();
        } else if (activeInspectorTab === 'motion') {
          loadMotion().then(renderMotionInspector);
        } else if (activeInspectorTab === 'theme') {
          renderThemeInspector();
        } else if (selectedId) {
          renderInspector();
        }

        // Query preview frame for its live state snapshot
        sendToPreview({ type: 'nova:get_state' });
      } catch (err) {
        console.error('Failed to load project:', err);
      }
    }

    async function pollStatus() {
      try {
        const res = await fetch('/__nova_api/status');
        if (!res.ok) return;
        const data = await res.json();
        updateMemoryBadge(data.memory);
        updateJobBadge(data.pipeline);
        updateGovernorBadge(data.governor);
      } catch {}
    }

    function updateJobBadge(pipeline) {
      if (!jobText || !jobIndicator) return;
      if (!pipeline) {
        jobText.textContent = 'pipeline: idle';
        jobIndicator.style.background = 'var(--success)';
        return;
      }
      const running = Number(pipeline.running || 0);
      const queued = Number(pipeline.queued || 0);
      const mode = pipeline.mode === 'child' ? 'worker' : 'inline';
      if (running > 0) {
        jobText.textContent = 'pipeline: compiling';
        jobIndicator.style.background = 'var(--warning)';
      } else if (queued > 0) {
        jobText.textContent = 'pipeline: queued';
        jobIndicator.style.background = 'var(--warning)';
      } else {
        const last = Number(pipeline.lastMs || 0);
        jobText.textContent = 'pipeline: idle (' + mode + ', ' + last.toFixed(0) + ' ms)';
        jobIndicator.style.background = 'var(--success)';
      }
    }

    function updateGovernorBadge(governor) {
      if (!governor) return;
      const mode = governor.mode || 'normal';
      if (mode === 'normal') {
        if (govIndicator) govIndicator.style.background = 'var(--success)';
        if (govText) govText.textContent = 'memory: normal';
        return;
      }
      if (govIndicator) govIndicator.style.background = mode === 'critical' ? 'var(--danger)' : 'var(--warning)';
      if (govText) {
        const released = Number(governor.releasedBytes || 0) / (1024 * 1024);
        govText.textContent = 'memory: ' + mode + ' (-' + released.toFixed(0) + ' MB)';
      }
    }

    function updateMemoryBadge(mem) {
      if (!mem) return;
      const rssMB = parseFloat(mem.rssMB || (mem.rss / (1024 * 1024)).toFixed(2));
      const budgetMB = ${PERFORMANCE_LIMITS.devServerRssBudgetMb};
      memText.textContent = 'RSS: ' + rssMB.toFixed(1) + ' MB / ' + budgetMB + ' MB';
      if (rssMB < ${PERFORMANCE_LIMITS.studioMeterWarnMb}) {
        memIndicator.style.background = 'var(--success)';
      } else if (rssMB < budgetMB) {
        memIndicator.style.background = 'var(--warning)';
      } else {
        memIndicator.style.background = 'var(--danger)';
      }
    }

    function updateToolbar() {
      btnUndo.disabled = !canUndo;
      btnRedo.disabled = !canRedo;
    }

    function findNode(node, id) {
      if (!node || typeof node === 'string') return null;
      if (node.id === id) return node;
      if (node.children) {
        for (const child of node.children) {
          if (child && typeof child !== 'string') {
            const found = findNode(child, id);
            if (found) return found;
          }
        }
      }
      return null;
    }

    function renderTree() {
      if (!activeDoc) {
        treeContainer.innerHTML = '<div class="empty-state">No active document</div>';
        return;
      }
      treeContainer.innerHTML = '';
      function walk(node, depth) {
        if (!node || typeof node === 'string') return;
        const div = document.createElement('div');
        div.className = 'tree-node' + (node.id === selectedId ? ' selected' : '');
        div.style.paddingLeft = (depth * 14 + 8) + 'px';

        let info = '';
        if (node.attributes) {
          if (node.tag === 'if') info = '(' + (node.attributes.condition || '') + ')';
          else if (node.tag === 'for') info = '(' + (node.attributes.each || 'item') + ' in ' + (node.attributes.in || '') + ')';
          else if (node.attributes.content !== undefined) info = '"' + node.attributes.content + '"';
          else if (node.attributes.label !== undefined) info = '"' + node.attributes.label + '"';
          else if (node.attributes.src !== undefined) info = node.attributes.src;
        }

        const tagDisplay = node.tag || node.type || 'element';
        div.innerHTML = '<span class="tree-node-type">' + escapeHtml(tagDisplay) + '</span>' +
          (info ? '<span class="tree-node-info">' + escapeHtml(info) + '</span>' : '');

        div.onclick = (e) => {
          e.stopPropagation();
          selectNode(node.id);
        };

        if (node.id !== activeDoc.id) {
          div.setAttribute('draggable', 'true');
          div.ondragstart = (e) => {
            e.stopPropagation();
            div.classList.add('dragging');
            startNodeDrag(e, node.id);
          };
          div.ondragend = (e) => {
            e.stopPropagation();
            div.classList.remove('dragging');
            endDrag(e);
          };
        }

        div.ondragover = (e) => {
          if (!activeDrag) return;
          if (activeDrag.type === 'node_move' && activeDrag.nodeId === node.id) return;
          e.preventDefault();
          e.stopPropagation();
          const rect = div.getBoundingClientRect();
          const relY = e.clientY - rect.top;
          const ratio = rect.height > 0 ? relY / rect.height : 0.5;
          const tag = (node.tag || node.type || '').toLowerCase();
          const isContainer = node.id === activeDoc.id || ['view', 'container', 'card', 'component'].includes(tag) || /^[A-Z]/.test(node.tag || '');

          div.classList.remove('drop-before', 'drop-after', 'drop-inside');
          if (isContainer && ratio > 0.25 && ratio < 0.75) {
            div.classList.add('drop-inside');
            div.setAttribute('data-drop-pos', 'inside');
          } else if (ratio < 0.5 && node.id !== activeDoc.id) {
            div.classList.add('drop-before');
            div.setAttribute('data-drop-pos', 'before');
          } else {
            div.classList.add('drop-after');
            div.setAttribute('data-drop-pos', 'after');
          }
        };

        div.ondragleave = (e) => {
          e.stopPropagation();
          div.classList.remove('drop-before', 'drop-after', 'drop-inside');
          div.removeAttribute('data-drop-pos');
        };

        div.ondrop = (e) => {
          e.preventDefault();
          e.stopPropagation();
          const pos = div.getAttribute('data-drop-pos') || 'after';
          div.classList.remove('drop-before', 'drop-after', 'drop-inside');
          div.removeAttribute('data-drop-pos');
          if (activeDrag) {
            handleDropAction(activeDrag, node.id, pos);
          }
          endDrag(e);
        };

        treeContainer.appendChild(div);

        if (node.children) {
          for (const child of node.children) {
            if (child && typeof child !== 'string') {
              walk(child, depth + 1);
            }
          }
        }
      }
      walk(activeDoc, 0);
    }

    function selectNode(id) {
      selectedId = id;
      renderTree();
      renderInspector();
      sendToPreview({ type: 'nova:highlight', id: id });
    }

    function renderInspector() {
      if (activeInspectorTab === 'state') {
        renderStateInspector();
        return;
      }
      if (activeInspectorTab === 'theme') {
        renderThemeInspector();
        return;
      }
      const node = findNode(activeDoc, selectedId);
      if (!node) {
        inspectorHeader.textContent = 'No element selected';
        inspectorBody.innerHTML = '<div class="empty-state">Select an element to inspect.</div>';
        return;
      }

      const rawTag = node.tag || node.type || 'element';
      const tag = rawTag.toLowerCase();
      inspectorHeader.textContent = rawTag + ' (' + node.id + ')';
      const attrs = node.attributes || {};
      const rawStyles = node.styles || {};
      let styles = rawStyles;
      const editingBreakpoint = activeEditBreakpoint && activeEditBreakpoint !== 'base';
      if (editingBreakpoint) {
        const prefix = activeEditBreakpoint + '_';
        styles = { ...rawStyles };
        for (const k of Object.keys(rawStyles)) {
          if (k.length > prefix.length && k.indexOf(prefix) === 0) {
            styles[k.slice(prefix.length)] = rawStyles[k];
          }
        }
      }

      let html = '<div class="panel-section">';
      html += '<div class="panel-section-title">Responsive</div>';
      html += '<div class="field-row"><label class="field-label">Editing</label>' +
        '<select class="field-select" onchange="setEditBreakpoint(this.value)">' +
        '<option value="base"' + (editingBreakpoint ? '' : ' selected') + '>Base (all sizes)</option>' +
        BREAKPOINTS.slice().reverse().map(b => '<option value="' + b.id + '"' + (activeEditBreakpoint === b.id ? ' selected' : '') + '>' + b.label + ' (\\u2265' + b.min + 'px)</option>').join('') +
        '</select></div>';
      html += '<div style="font-size:11px; color:var(--text-muted); margin-top:4px;">' +
        (editingBreakpoint
          ? 'Style edits below apply to <b>' + activeEditBreakpoint.toUpperCase() + '</b>. Clear a field to remove the override.'
          : 'Style edits below are the base (all sizes). Pick a breakpoint to author overrides.') +
        '</div>';
      html += '</div>';

      html += '<div class="panel-section">';
      html += '<div class="panel-section-title">Attributes</div>';

      if (tag === 'text') {
        html += '<div class="field-row"><label class="field-label">Content</label>' +
          '<input class="field-input" id="attr-content" value="' + escapeHtml(attrs.content !== undefined ? String(attrs.content) : '') + '" onchange="updateAttr(\\'content\\', this.value)" onkeydown="if(event.key===\\'Enter\\') this.blur()" /></div>';
      } else if (tag === 'button') {
        html += '<div class="field-row"><label class="field-label">Label</label>' +
          '<input class="field-input" id="attr-label" value="' + escapeHtml(attrs.label !== undefined ? String(attrs.label) : '') + '" onchange="updateAttr(\\'label\\', this.value)" onkeydown="if(event.key===\\'Enter\\') this.blur()" /></div>';
      } else if (tag === 'image') {
        html += '<div class="field-row"><label class="field-label">Image URL (src)</label>' +
          '<input class="field-input" id="attr-src" value="' + escapeHtml(attrs.src !== undefined ? String(attrs.src) : '') + '" onchange="updateAttr(\\'src\\', this.value)" onkeydown="if(event.key===\\'Enter\\') this.blur()" /></div>';
        html += '<div class="field-row"><label class="field-label">Alt Text</label>' +
          '<input class="field-input" id="attr-alt" value="' + escapeHtml(attrs.alt !== undefined ? String(attrs.alt) : '') + '" onchange="updateAttr(\\'alt\\', this.value)" onkeydown="if(event.key===\\'Enter\\') this.blur()" /></div>';
      } else if (tag === 'if') {
        html += '<div class="field-row"><label class="field-label">Condition</label>' +
          '<input class="field-input" id="attr-condition" value="' + escapeHtml(attrs.condition !== undefined ? String(attrs.condition) : '') + '" placeholder="e.g. isActive or count > 0" onchange="updateAttr(\\'condition\\', this.value)" onkeydown="if(event.key===\\'Enter\\') this.blur()" /></div>';
      } else if (tag === 'for') {
        html += '<div class="field-row"><label class="field-label">Variable (each)</label>' +
          '<input class="field-input" id="attr-each" value="' + escapeHtml(attrs.each !== undefined ? String(attrs.each) : 'item') + '" placeholder="item" onchange="updateAttr(\\'each\\', this.value)" onkeydown="if(event.key===\\'Enter\\') this.blur()" /></div>';
        html += '<div class="field-row"><label class="field-label">Collection (in)</label>' +
          '<input class="field-input" id="attr-in" value="' + escapeHtml(attrs.in !== undefined ? String(attrs.in) : '') + '" placeholder="items" onchange="updateAttr(\\'in\\', this.value)" onkeydown="if(event.key===\\'Enter\\') this.blur()" /></div>';
      } else {
        html += '<div style="font-size:11px; color:var(--text-muted); margin-bottom: 8px;">No built-in attributes for ' + escapeHtml(rawTag) + '</div>';
      }

      // Render custom attributes if present
      const knownAttrs = new Set(['content', 'label', 'src', 'alt', 'condition', 'each', 'in', 'style', 'onclick']);
      const customAttrKeys = Object.keys(attrs).filter(k => !knownAttrs.has(k.toLowerCase()));
      if (customAttrKeys.length > 0) {
        html += '<div style="font-size:11px; font-weight:600; color:var(--text-muted); margin: 8px 0 4px 0;">Custom Attributes</div>';
        for (const k of customAttrKeys) {
          html += '<div class="field-row"><label class="field-label">' + escapeHtml(k) + '</label>' +
            '<input class="field-input" data-attr-key="' + escapeHtml(k) + '" value="' + escapeHtml(attrs[k] !== undefined ? String(attrs[k]) : '') + '" onchange="updateAttr(this.dataset.attrKey, this.value)" onkeydown="if(event.key===\\'Enter\\') this.blur()" /></div>';
        }
      }
      html += '</div>';

      // Styles Section
      html += '<div class="panel-section">';
      html += '<div class="panel-section-title">Layout & Display</div>';
      html += '<div class="field-grid">';
      html += '<div class="field-row"><label class="field-label">Display</label>' +
        renderSelect('style-display', styles['display'], ['flex', 'block', 'inline-block', 'none'], "updateStyle('display', this.value)") + '</div>';
      html += '<div class="field-row"><label class="field-label">Direction</label>' +
        renderSelect('style-flex-direction', styles['flex-direction'], ['column', 'row'], "updateStyle('flex-direction', this.value)") + '</div>';
      html += '</div>';

      html += '<div class="field-grid">';
      html += '<div class="field-row"><label class="field-label">Justify</label>' +
        renderSelect('style-justify-content', styles['justify-content'], ['flex-start', 'center', 'flex-end', 'space-between'], "updateStyle('justify-content', this.value)") + '</div>';
      html += '<div class="field-row"><label class="field-label">Align Items</label>' +
        renderSelect('style-align-items', styles['align-items'], ['stretch', 'center', 'flex-start', 'flex-end'], "updateStyle('align-items', this.value)") + '</div>';
      html += '</div>';

      html += '<div class="field-grid">';
      html += '<div class="field-row"><label class="field-label">Wrap</label>' +
        renderSelect('style-flex-wrap', styles['flex-wrap'], ['nowrap', 'wrap', 'wrap-reverse'], "updateStyle('flex-wrap', this.value)") + '</div>';
      html += '<div class="field-row"><label class="field-label">Gap</label>' +
        '<input class="field-input" value="' + escapeHtml(styles['gap'] !== undefined && styles['gap'] !== null ? String(styles['gap']) : '') + '" placeholder="8px" onchange="updateStyle(\\'gap\\', this.value)" onkeydown="if(event.key===\\'Enter\\') this.blur()" /></div>';
      html += '</div>';

      html += '<div class="field-grid">';
      html += '<div class="field-row"><label class="field-label">Position</label>' +
        renderSelect('style-position', styles['position'], ['static', 'relative', 'absolute', 'fixed', 'sticky'], "updateStyle('position', this.value)") + '</div>';
      html += '<div class="field-row"><label class="field-label">Overflow</label>' +
        renderSelect('style-overflow', styles['overflow'], ['visible', 'hidden', 'auto', 'scroll'], "updateStyle('overflow', this.value)") + '</div>';
      html += '</div>';
      html += '</div>';

      // Spacing & Sizing
      html += '<div class="panel-section">';
      html += '<div class="panel-section-title">Spacing & Sizing</div>';
      html += '<div class="field-grid">';
      html += '<div class="field-row"><label class="field-label">Padding</label>' +
        '<input class="field-input" value="' + escapeHtml(styles['padding'] !== undefined && styles['padding'] !== null ? String(styles['padding']) : '') + '" placeholder="16px" onchange="updateStyle(\\'padding\\', this.value)" onkeydown="if(event.key===\\'Enter\\') this.blur()" /></div>';
      html += '<div class="field-row"><label class="field-label">Margin</label>' +
        '<input class="field-input" value="' + escapeHtml(styles['margin'] !== undefined && styles['margin'] !== null ? String(styles['margin']) : '') + '" placeholder="0px" onchange="updateStyle(\\'margin\\', this.value)" onkeydown="if(event.key===\\'Enter\\') this.blur()" /></div>';
      html += '</div>';

      html += '<div class="field-grid">';
      html += '<div class="field-row"><label class="field-label">Width</label>' +
        '<input class="field-input" value="' + escapeHtml(styles['width'] !== undefined && styles['width'] !== null ? String(styles['width']) : '') + '" placeholder="auto" onchange="updateStyle(\\'width\\', this.value)" onkeydown="if(event.key===\\'Enter\\') this.blur()" /></div>';
      html += '<div class="field-row"><label class="field-label">Height</label>' +
        '<input class="field-input" value="' + escapeHtml(styles['height'] !== undefined && styles['height'] !== null ? String(styles['height']) : '') + '" placeholder="auto" onchange="updateStyle(\\'height\\', this.value)" onkeydown="if(event.key===\\'Enter\\') this.blur()" /></div>';
      html += '</div>';
      html += '</div>';

      // Appearance
      html += '<div class="panel-section">';
      html += '<div class="panel-section-title">Appearance</div>';
      html += '<div class="field-grid">';
      html += '<div class="field-row"><label class="field-label">Background</label>' +
        '<input class="field-input" value="' + escapeHtml(styles['background'] !== undefined && styles['background'] !== null ? String(styles['background']) : '') + '" placeholder="#ffffff" onchange="updateStyle(\\'background\\', this.value)" onkeydown="if(event.key===\\'Enter\\') this.blur()" /></div>';
      html += '<div class="field-row"><label class="field-label">Text Color</label>' +
        '<input class="field-input" value="' + escapeHtml(styles['color'] !== undefined && styles['color'] !== null ? String(styles['color']) : '') + '" placeholder="#000000" onchange="updateStyle(\\'color\\', this.value)" onkeydown="if(event.key===\\'Enter\\') this.blur()" /></div>';
      html += '</div>';

      html += '<div class="field-grid">';
      html += '<div class="field-row"><label class="field-label">Font Size</label>' +
        '<input class="field-input" value="' + escapeHtml(styles['font-size'] !== undefined && styles['font-size'] !== null ? String(styles['font-size']) : '') + '" placeholder="14px" onchange="updateStyle(\\'font-size\\', this.value)" onkeydown="if(event.key===\\'Enter\\') this.blur()" /></div>';
      html += '<div class="field-row"><label class="field-label">Border Radius</label>' +
        '<input class="field-input" value="' + escapeHtml(styles['border-radius'] !== undefined && styles['border-radius'] !== null ? String(styles['border-radius']) : '') + '" placeholder="4px" onchange="updateStyle(\\'border-radius\\', this.value)" onkeydown="if(event.key===\\'Enter\\') this.blur()" /></div>';
      html += '</div>';
      html += '</div>';

      // Typography
      html += '<div class="panel-section">';
      html += '<div class="panel-section-title">Typography</div>';
      html += '<div class="field-row"><label class="field-label">Font Family</label>' +
        renderSelect('style-font-family', styles['font-family'], ['system-ui', 'serif', 'monospace', 'Georgia', 'Inter'], "updateStyle('font-family', this.value)") + '</div>';
      html += '<div class="field-grid">';
      html += '<div class="field-row"><label class="field-label">Weight</label>' +
        renderSelect('style-font-weight', styles['font-weight'], ['300', '400', '500', '600', '700', '800'], "updateStyle('font-weight', this.value)") + '</div>';
      html += '<div class="field-row"><label class="field-label">Text Align</label>' +
        renderSelect('style-text-align', styles['text-align'], ['left', 'center', 'right', 'justify'], "updateStyle('text-align', this.value)") + '</div>';
      html += '</div>';
      html += '<div class="field-grid">';
      html += '<div class="field-row"><label class="field-label">Line Height</label>' +
        '<input class="field-input" value="' + escapeHtml(styles['line-height'] !== undefined && styles['line-height'] !== null ? String(styles['line-height']) : '') + '" placeholder="1.5" onchange="updateStyle(\\'line-height\\', this.value)" onkeydown="if(event.key===\\'Enter\\') this.blur()" /></div>';
      html += '<div class="field-row"><label class="field-label">Letter Spacing</label>' +
        '<input class="field-input" value="' + escapeHtml(styles['letter-spacing'] !== undefined && styles['letter-spacing'] !== null ? String(styles['letter-spacing']) : '') + '" placeholder="0.02em" onchange="updateStyle(\\'letter-spacing\\', this.value)" onkeydown="if(event.key===\\'Enter\\') this.blur()" /></div>';
      html += '</div>';
      html += '</div>';

      // Borders
      html += '<div class="panel-section">';
      html += '<div class="panel-section-title">Borders</div>';
      html += '<div class="field-grid">';
      html += '<div class="field-row"><label class="field-label">Width</label>' +
        '<input class="field-input" value="' + escapeHtml(styles['border-width'] !== undefined && styles['border-width'] !== null ? String(styles['border-width']) : '') + '" placeholder="1px" onchange="updateStyle(\\'border-width\\', this.value)" onkeydown="if(event.key===\\'Enter\\') this.blur()" /></div>';
      html += '<div class="field-row"><label class="field-label">Style</label>' +
        renderSelect('style-border-style', styles['border-style'], ['none', 'solid', 'dashed', 'dotted'], "updateStyle('border-style', this.value)") + '</div>';
      html += '</div>';
      html += '<div class="field-grid">';
      html += '<div class="field-row"><label class="field-label">Color</label>' +
        '<input class="field-input" value="' + escapeHtml(styles['border-color'] !== undefined && styles['border-color'] !== null ? String(styles['border-color']) : '') + '" placeholder="#e5e7eb" onchange="updateStyle(\\'border-color\\', this.value)" onkeydown="if(event.key===\\'Enter\\') this.blur()" /></div>';
      html += '<div class="field-row"><label class="field-label">Box Shadow</label>' +
        '<input class="field-input" value="' + escapeHtml(styles['box-shadow'] !== undefined && styles['box-shadow'] !== null ? String(styles['box-shadow']) : '') + '" placeholder="0 1px 2px rgba(0,0,0,.1)" onchange="updateStyle(\\'box-shadow\\', this.value)" onkeydown="if(event.key===\\'Enter\\') this.blur()" /></div>';
      html += '</div>';
      html += '</div>';

      // Event & Actions Editor
      const currentOnClick = attrs.onClick !== undefined ? String(attrs.onClick) : (attrs.onclick !== undefined ? String(attrs.onclick) : '');
      html += '<div class="panel-section">';
      html += '<div class="panel-section-title">Events & Actions</div>';
      html += '<div class="field-row">';
      html += '<label class="field-label">onClick Handler (Action / Expression)</label>';
      html += '<input class="field-input" id="attr-onclick" style="font-family: monospace;" value="' + escapeHtml(currentOnClick) + '" placeholder="e.g. count += 1 or isOpen = !isOpen" onchange="updateAttr(\\'onClick\\', this.value)" onkeydown="if(event.key===\\'Enter\\') this.blur()" />';
      html += '</div>';

      // Quick action presets builder
      const firstState = projectStateDefs[0]?.name || Object.keys(liveState)[0] || 'count';
      html += '<div style="font-size:11px; color:var(--text-muted); margin-top:4px;">Quick Action Presets:</div>';
      html += '<div class="action-presets-row">';
      html += '<button type="button" class="action-preset-btn" onclick="updateAttr(\\'onClick\\', \\'' + escapeHtml(firstState) + ' += 1\\'); renderInspector();">+' + escapeHtml(firstState) + '</button>';
      html += '<button type="button" class="action-preset-btn" onclick="updateAttr(\\'onClick\\', \\'' + escapeHtml(firstState) + ' -= 1\\'); renderInspector();">-' + escapeHtml(firstState) + '</button>';
      html += '<button type="button" class="action-preset-btn" onclick="updateAttr(\\'onClick\\', \\'' + escapeHtml(firstState) + ' = !' + escapeHtml(firstState) + '\\'); renderInspector();">Toggle ' + escapeHtml(firstState) + '</button>';
      html += '<button type="button" class="action-preset-btn" onclick="updateAttr(\\'onClick\\', \\'navigate(\\\'/\\\')\\'); renderInspector();">navigate(\'/\')</button>';
      html += '<button type="button" class="action-preset-btn" style="color: #f87171; border-color: rgba(239, 68, 68, 0.3);" onclick="updateAttr(\\'onClick\\', \\'\\'); renderInspector();">Clear</button>';
      html += '</div>';
      html += '</div>';

      // Actions
      if (node.id !== activeDoc.id) {
        html += '<div class="panel-section">';
        html += '<button class="danger-btn" onclick="deleteSelected()">Delete Element</button>';
        html += '</div>';
      }

      inspectorBody.innerHTML = html;
    }

    function renderStateInspector() {
      inspectorHeader.textContent = 'Active Component State';
      let html = '';

      // Reactive State Section
      html += '<div class="panel-section">';
      html += '<div class="panel-section-title">Reactive State (Live Mutators)</div>';

      const stateKeys = Object.keys(liveState);
      const allKeys = Array.from(new Set([...projectStateDefs.map(s => s.name), ...stateKeys]));

      if (allKeys.length === 0) {
        html += '<div class="empty-state" style="padding: 12px 0;">No state variables declared in this component.</div>';
      } else {
        for (const key of allKeys) {
          const val = liveState[key];
          const def = projectStateDefs.find(s => s.name === key);
          const type = def ? def.type : typeof val;

          html += '<div class="state-item-card">';
          html += '<div class="state-item-header">';
          html += '<span class="state-key-name">state.' + escapeHtml(key) + '</span>';
          html += '<span class="state-type-badge">' + escapeHtml(type) + '</span>';
          html += '</div>';

          if (type === 'boolean' || typeof val === 'boolean') {
            const isChecked = Boolean(val);
            html += '<div style="display:flex; align-items:center; justify-content:space-between; gap:8px;">';
            html += '<span style="font-size:12px; color:var(--text-muted);">' + (isChecked ? 'true' : 'false') + '</span>';
            html += '<button class="btn" data-key="' + escapeHtml(key) + '" data-next="' + (!isChecked) + '" onclick="mutateLiveState(this.dataset.key, this.dataset.next === \\'true\\', \\'boolean\\')" style="padding:3px 10px; font-size:11px;">Toggle (' + (!isChecked) + ')</button>';
            html += '</div>';
          } else if (type === 'number' || typeof val === 'number') {
            const numVal = typeof val === 'number' ? val : (parseFloat(val) || 0);
            html += '<div style="display:flex; align-items:center; gap:6px;">';
            html += '<button class="btn" onclick="const inp=this.nextElementSibling; if(inp) mutateLiveState(inp.dataset.key, (parseFloat(inp.value)||0) - 1, \\'number\\')" style="padding:4px 8px;">-1</button>';
            html += '<input class="field-input" type="number" data-key="' + escapeHtml(key) + '" value="' + numVal + '" onchange="mutateLiveState(this.dataset.key, this.value, \\'number\\')" onkeydown="if(event.key===\\'Enter\\') mutateLiveState(this.dataset.key, this.value, \\'number\\')" style="text-align:center; font-family:monospace;" />';
            html += '<button class="btn" onclick="const inp=this.previousElementSibling; if(inp) mutateLiveState(inp.dataset.key, (parseFloat(inp.value)||0) + 1, \\'number\\')" style="padding:4px 8px;">+1</button>';
            html += '</div>';
          } else {
            const strVal = val !== undefined ? String(val) : '';
            html += '<div style="display:flex; gap:6px;">';
            html += '<input class="field-input" data-key="' + escapeHtml(key) + '" value="' + escapeHtml(strVal) + '" onchange="mutateLiveState(this.dataset.key, this.value, \\'string\\')" onkeydown="if(event.key===\\'Enter\\') mutateLiveState(this.dataset.key, this.value, \\'string\\')" style="font-family:monospace;" />';
            html += '<button class="btn" onclick="const inp=this.previousElementSibling; if(inp) mutateLiveState(inp.dataset.key, inp.value, \\'string\\')" style="padding:4px 8px;">Set</button>';
            html += '</div>';
          }
          html += '</div>';
        }
      }
      html += '</div>';

      // Props Section (Read-Only / Component Contract)
      html += '<div class="panel-section">';
      html += '<div class="panel-section-title">Component Props Contract</div>';
      if (projectPropsDefs.length === 0) {
        html += '<div class="empty-state" style="padding: 12px 0;">No props defined for entry component.</div>';
      } else {
        for (const prop of projectPropsDefs) {
          html += '<div class="state-item-card">';
          html += '<div class="state-item-header">';
          html += '<span class="state-key-name">prop.' + escapeHtml(prop.name) + '</span>';
          html += '<span class="state-type-badge">' + escapeHtml(prop.type) + '</span>';
          html += '</div>';
          if (prop.defaultValue !== undefined) {
            html += '<div style="font-size:11px; color:var(--text-muted); font-family:monospace;">default: ' + escapeHtml(JSON.stringify(prop.defaultValue) ?? '') + '</div>';
          }
          html += '</div>';
        }
      }
      html += '</div>';

      inspectorBody.innerHTML = html;
    }

    function renderThemeInspector() {
      inspectorHeader.textContent = 'Global Project Theme & Fluid Effects';
      let html = '';

      // Theme Mode Section
      html += '<div class="panel-section">';
      html += '<div class="panel-section-title">Theme Mode</div>';
      html += '<div style="display:flex; gap:8px;">';
      html += '<button type="button" class="btn ' + (currentTheme === 'dark' ? 'active' : '') + '" style="flex:1; padding:6px; ' + (currentTheme === 'dark' ? 'border-color:var(--accent); color:var(--accent); background:rgba(56,189,248,0.1);' : '') + '" onclick="setThemeMode(\\'dark\\')">Dark Theme</button>';
      html += '<button type="button" class="btn ' + (currentTheme === 'light' ? 'active' : '') + '" style="flex:1; padding:6px; ' + (currentTheme === 'light' ? 'border-color:var(--accent); color:var(--accent); background:rgba(56,189,248,0.1);' : '') + '" onclick="setThemeMode(\\'light\\')">Light Theme</button>';
      html += '<button type="button" class="btn ' + (currentTheme === 'system' ? 'active' : '') + '" style="flex:1; padding:6px; ' + (currentTheme === 'system' ? 'border-color:var(--accent); color:var(--accent); background:rgba(56,189,248,0.1);' : '') + '" onclick="setThemeMode(\\'system\\')">Auto</button>';
      html += '</div>';
      html += '</div>';

      // Fixed presets. A preset sets the palette; individual colours below
      // can still override it.
      html += '<div class="panel-section">';
      html += '<div class="panel-section-title">Theme Presets</div>';
      html += '<div style="display:grid; grid-template-columns:1fr 1fr; gap:6px;">';
      for (var pi = 0; pi < THEME_PRESETS.length; pi++) {
        var preset = THEME_PRESETS[pi];
        var presetPalette = preset[themePreviewMode()];
        var presetActive = currentThemePreset === preset.name;
        html += '<button type="button" class="action-preset-btn" title="' + escapeHtml(preset.description) + '" style="display:flex; align-items:center; gap:6px; padding:6px; ' + (presetActive ? 'border-color:var(--accent); color:var(--accent);' : '') + '" onclick="applyThemePreset(\\'' + preset.name + '\\')">' +
          '<span style="display:inline-flex; gap:2px; flex:none;">' +
          '<span style="width:8px; height:8px; border-radius:2px; background:' + escapeHtml(presetPalette.primaryColor) + ';"></span>' +
          '<span style="width:8px; height:8px; border-radius:2px; background:' + escapeHtml(presetPalette.secondaryColor) + ';"></span>' +
          '<span style="width:8px; height:8px; border-radius:2px; background:' + escapeHtml(presetPalette.accentColor) + ';"></span>' +
          '</span>' +
          '<span style="font-size:11px;">' + escapeHtml(preset.label) + '</span>' +
          '</button>';
      }
      html += '</div>';
      html += '</div>';

      // Design Token Colors
      const primary = currentThemeTokens.primaryColor || (currentTheme === 'light' ? '#0284c7' : '#38bdf8');
      const secondary = currentThemeTokens.secondaryColor || (currentTheme === 'light' ? '#6366f1' : '#818cf8');
      const accent = currentThemeTokens.accentColor || '#ec4899';
      const bg = currentThemeTokens.backgroundColor || (currentTheme === 'light' ? '#f8fafc' : '#0f172a');
      const radius = currentThemeTokens.borderRadius || '8px';

      html += '<div class="panel-section">';
      html += '<div class="panel-section-title">Brand & Theme Colors</div>';

      function renderColorRow(label, key, val) {
        const hex = (val && val.startsWith('#') && val.length === 7) ? val : '#38bdf8';
        return '<div class="field-row">' +
          '<label class="field-label">' + escapeHtml(label) + '</label>' +
          '<div class="color-picker-row">' +
          '<input type="color" class="color-picker-input" value="' + escapeHtml(hex) + '" onchange="currentThemeTokens.' + key + '=this.value; renderThemeInspector();" />' +
          '<input class="field-input" value="' + escapeHtml(val) + '" placeholder="#hex" onchange="currentThemeTokens.' + key + '=this.value; renderThemeInspector();" onkeydown="if(event.key===\\'Enter\\') this.blur()" style="font-family:monospace;" />' +
          '</div></div>';
      }

      html += renderColorRow('Primary Color', 'primaryColor', primary);
      html += renderColorRow('Secondary Color', 'secondaryColor', secondary);
      html += renderColorRow('Accent Color', 'accentColor', accent);
      html += renderColorRow('Background Color', 'backgroundColor', bg);

      // Border Radius
      html += '<div class="field-row">';
      html += '<label class="field-label">Border Radius</label>';
      html += '<div style="display:flex; flex-wrap:wrap; gap:4px; margin-bottom:6px;">';
      const radiusPresets = ['0px', '4px', '8px', '12px', '16px', '9999px'];
      for (const r of radiusPresets) {
        const isSel = radius === r;
        html += '<button type="button" class="action-preset-btn" style="' + (isSel ? 'border-color:var(--accent); background:var(--accent); color:#0f172a;' : '') + '" onclick="currentThemeTokens.borderRadius=\\'' + r + '\\'; renderThemeInspector();">' + r + '</button>';
      }
      html += '</div>';
      html += '<input class="field-input" value="' + escapeHtml(radius) + '" placeholder="e.g. 8px" onchange="currentThemeTokens.borderRadius=this.value; renderThemeInspector();" onkeydown="if(event.key===\\'Enter\\') this.blur()" style="font-family:monospace;" />';
      html += '</div>';
      html += '</div>';

      // Liquid / Fluid Animation Suite
      const anim = currentThemeTokens.animation || { enabled: false, type: 'liquid-mesh', speed: 12, fluidity: 40 };
      const isAnimEnabled = Boolean(anim.enabled);
      const animType = anim.type || 'liquid-mesh';
      const animSpeed = anim.speed !== undefined ? Number(anim.speed) : 12;
      const animFluidity = anim.fluidity !== undefined ? Number(anim.fluidity) : 40;

      html += '<div class="panel-section">';
      html += '<div class="panel-section-title" style="display:flex; justify-content:space-between; align-items:center;">';
      html += '<span>Liquid & Fluid Animation</span>';
      html += '<span style="font-size:10px; color:var(--accent); font-weight:normal;">Zero-GPU Paused</span>';
      html += '</div>';

      html += '<div class="field-row" style="display:flex; align-items:center; justify-content:space-between; background:var(--bg-card); padding:8px 10px; border-radius:6px; border:1px solid var(--border);">';
      html += '<div>';
      html += '<div style="font-size:12px; font-weight:600; color:var(--text-main);">Animation Active</div>';
      html += '<div style="font-size:10px; color:var(--text-muted);">Fluid background movement</div>';
      html += '</div>';
      html += '<label style="position:relative; display:inline-block; width:38px; height:20px; cursor:pointer;">';
      html += '<input type="checkbox" ' + (isAnimEnabled ? 'checked' : '') + ' onchange="currentThemeTokens.animation = currentThemeTokens.animation || {}; currentThemeTokens.animation.enabled = this.checked; renderThemeInspector();" style="opacity:0; width:0; height:0;" />';
      html += '<span style="position:absolute; cursor:pointer; top:0; left:0; right:0; bottom:0; background:' + (isAnimEnabled ? 'var(--accent)' : 'rgba(148,163,184,0.3)') + '; transition:.2s; border-radius:20px;"></span>';
      html += '<span style="position:absolute; height:14px; width:14px; left:' + (isAnimEnabled ? '20px' : '3px') + '; bottom:3px; background:white; transition:.2s; border-radius:50%;"></span>';
      html += '</label>';
      html += '</div>';

      if (isAnimEnabled) {
        html += '<div class="field-row" style="margin-top:10px;">';
        html += '<label class="field-label">Fluid Animation Style</label>';
        html += '<select class="field-select" onchange="currentThemeTokens.animation = currentThemeTokens.animation || {}; currentThemeTokens.animation.type=this.value; renderThemeInspector();">';
        const animOptions = [
          { val: 'liquid-mesh', label: 'Liquid Mesh (Wave Gradients)' },
          { val: 'aurora-flow', label: 'Aurora Flow (Northern Lights)' },
          { val: 'gradient-shift', label: 'Gradient Shift (Linear Wave)' },
          { val: 'pulse-glow', label: 'Pulse Glow (Ambient Liquid Aura)' },
        ];
        for (const opt of animOptions) {
          html += '<option value="' + opt.val + '"' + (animType === opt.val ? ' selected' : '') + '>' + opt.label + '</option>';
        }
        html += '</select>';
        html += '</div>';

        html += '<div class="field-row">';
        html += '<div style="display:flex; justify-content:space-between; margin-bottom:4px;">';
        html += '<label class="field-label" style="margin:0;">Flow Speed (Duration)</label>';
        html += '<span class="range-val-badge">' + animSpeed + 's</span>';
        html += '</div>';
        html += '<div class="range-slider-row">';
        html += '<input type="range" class="range-slider-input" min="4" max="30" step="1" value="' + animSpeed + '" oninput="currentThemeTokens.animation = currentThemeTokens.animation || {}; currentThemeTokens.animation.speed=Number(this.value); this.parentElement.previousElementSibling.querySelector(\\'.range-val-badge\\').textContent=this.value+\\'s\\';" />';
        html += '</div>';
        html += '<div style="display:flex; justify-content:space-between; font-size:10px; color:var(--text-muted); margin-top:2px;"><span>Fast (4s)</span><span>Gentle (30s)</span></div>';
        html += '</div>';

        html += '<div class="field-row">';
        html += '<div style="display:flex; justify-content:space-between; margin-bottom:4px;">';
        html += '<label class="field-label" style="margin:0;">Fluidity / Blur Depth</label>';
        html += '<span class="range-val-badge">' + animFluidity + '%</span>';
        html += '</div>';
        html += '<div class="range-slider-row">';
        html += '<input type="range" class="range-slider-input" min="10" max="80" step="5" value="' + animFluidity + '" oninput="currentThemeTokens.animation = currentThemeTokens.animation || {}; currentThemeTokens.animation.fluidity=Number(this.value); this.parentElement.previousElementSibling.querySelector(\\'.range-val-badge\\').textContent=this.value+\\'%\\';" />';
        html += '</div>';
        html += '<div style="display:flex; justify-content:space-between; font-size:10px; color:var(--text-muted); margin-top:2px;"><span>Subtle (10%)</span><span>Deep Fluid (80%)</span></div>';
        html += '</div>';
      }

      html += '</div>';

      // Action Buttons: Save & Reset
      html += '<div class="panel-section">';
      html += '<button type="button" class="theme-save-btn" id="save-theme-btn" onclick="saveThemeSettings()">';
      html += '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"></path><polyline points="17 21 17 13 7 13 7 21"></polyline><polyline points="7 3 7 8 15 8"></polyline></svg>';
      html += 'Save Theme to Project';
      html += '</button>';

      html += '<button type="button" class="btn" style="width:100%; margin-top:8px; font-size:11px;" onclick="resetThemeDefaults()">Reset Theme Defaults</button>';
      html += '</div>';

      inspectorBody.innerHTML = html;
    }

    function resetThemeDefaults() {
      currentTheme = 'dark';
      currentThemePreset = '';
      currentThemeTokens = {
        primaryColor: '#38bdf8',
        secondaryColor: '#818cf8',
        accentColor: '#ec4899',
        backgroundColor: '#0f172a',
        surfaceColor: '#1e293b',
        borderColor: '#334155',
        mutedColor: '#94a3b8',
        borderRadius: '8px',
        animation: {
          enabled: false,
          type: 'liquid-mesh',
          speed: 12,
          fluidity: 40
        }
      };
      renderThemeInspector();
    }

    async function saveThemeSettings() {
      try {
        const btn = document.getElementById('save-theme-btn');
        if (btn) btn.innerHTML = 'Saving...';
        const res = await fetch('/__nova_api/theme', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            theme: currentTheme,
            themePreset: currentThemePreset,
            themeTokens: currentThemeTokens
          })
        });
        const data = await res.json();
        if (data.success) {
          if (btn) {
            btn.innerHTML = 'Saved to Project!';
            btn.style.background = 'var(--success)';
            btn.style.color = '#ffffff';
            setTimeout(() => {
              if (btn) {
                btn.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"></path><polyline points="17 21 17 13 7 13 7 21"></polyline><polyline points="7 3 7 8 15 8"></polyline></svg> Save Theme to Project';
                btn.style.background = '';
                btn.style.color = '';
              }
            }, 2000);
          }
          reloadPreview();
        }
      } catch (err) {
        console.error('Failed to save theme settings:', err);
      }
    }

    // -----------------------------------------------------------------------
    // Motion timeline editor (GAP-MOT-02)
    // -----------------------------------------------------------------------
    const MOTION_TRIGGERS = ['load', 'scroll', 'hover', 'click', 'focus'];
    const MOTION_EASINGS = ['ease', 'ease-in', 'ease-out', 'ease-in-out', 'linear', 'steps(4, end)'];

    async function loadMotion() {
      try {
        const res = await fetch('/__nova_api/motion');
        if (!res.ok) return;
        const data = await res.json();
        if (data && data.motion && Array.isArray(data.motion.animations)) {
          motionDoc = { animations: data.motion.animations };
        } else {
          motionDoc = { animations: [] };
        }
        if (selectedAnimIndex >= motionDoc.animations.length) selectedAnimIndex = motionDoc.animations.length - 1;
      } catch (err) {
        console.error('Failed to load motion document:', err);
      }
    }

    function motionKeyframesName(name) {
      return 'nv-kf-' + String(name || '').replace(/[^A-Za-z0-9_-]/g, '-');
    }

    function motionPreviewCss() {
      const anim = motionDoc.animations[selectedAnimIndex];
      if (!anim) return '';
      const frames = (anim.keyframes || []).slice().sort(function (a, b) {
        return motionOffsetFraction(a.offset) - motionOffsetFraction(b.offset);
      }).map(function (kf) {
        const decls = Object.keys(kf.properties || {}).map(function (p) {
          return p + ': ' + String(kf.properties[p]);
        }).join('; ');
        return motionOffsetPercent(kf.offset) + ' { ' + decls + ' }';
      }).join(' ');
      return '@keyframes ' + motionKeyframesName(anim.name) + ' { ' + frames + ' }';
    }

    function motionOffsetFraction(offset) {
      if (typeof offset === 'number') return offset;
      if (offset === 'from') return 0;
      if (offset === 'to') return 1;
      const n = parseFloat(offset);
      return isNaN(n) ? 0 : n / 100;
    }

    function motionOffsetPercent(offset) {
      if (typeof offset === 'number') return Math.round(offset * 10000) / 100 + '%';
      if (offset === 'from') return '0%';
      if (offset === 'to') return '100%';
      return String(offset);
    }

    function renderMotionInspector() {
      inspectorHeader.textContent = 'Motion Keyframes';
      let html = '';

      html += '<div class="panel-group">';
      html += '<div class="panel-group-title">Animations</div>';
      html += '<div style="display:flex; gap:6px; align-items:center; margin-bottom:8px;">';
      html += '<select class="field-input" id="motion-anim-select" style="flex:1;" onchange="selectAnimation(parseInt(this.value,10))">';
      if (motionDoc.animations.length === 0) {
        html += '<option value="-1">(no animations)</option>';
      } else {
        for (let i = 0; i < motionDoc.animations.length; i++) {
          const a = motionDoc.animations[i];
          html += '<option value="' + i + '"' + (i === selectedAnimIndex ? ' selected' : '') + '>' + escapeHtml(a.name) + '</option>';
        }
      }
      html += '</select>';
      html += '<button type="button" class="pb-btn" onclick="addAnimation()" title="Add animation">+</button>';
      html += '<button type="button" class="pb-btn" onclick="removeAnimation()" title="Delete animation">−</button>';
      html += '</div>';
      html += '</div>';

      const anim = motionDoc.animations[selectedAnimIndex];
      if (anim) {
        html += '<div class="panel-group">';
        html += '<div class="panel-group-title">Timing</div>';
        html += '<div class="field-row"><label>Name</label><input class="field-input" value="' + escapeHtml(anim.name) + '" onchange="updateAnimField(\\'name\\', this.value)"></div>';
        html += '<div class="field-row"><label>Duration</label><input class="field-input" value="' + escapeHtml(String(anim.duration)) + '" onchange="updateAnimField(\\'duration\\', this.value)"></div>';
        html += '<div class="field-row"><label>Delay</label><input class="field-input" value="' + escapeHtml(String(anim.delay || 0)) + '" onchange="updateAnimField(\\'delay\\', this.value)"></div>';
        html += '<div class="field-row"><label>Easing</label><select class="field-input" onchange="updateAnimField(\\'easing\\', this.value)">';
        for (const ez of MOTION_EASINGS) {
          html += '<option value="' + ez + '"' + (anim.easing === ez ? ' selected' : '') + '>' + ez + '</option>';
        }
        html += '</select></div>';
        html += '<div class="field-row"><label>Trigger</label><select class="field-input" onchange="updateAnimField(\\'trigger\\', this.value)">';
        for (const tr of MOTION_TRIGGERS) {
          html += '<option value="' + tr + '"' + ((anim.trigger || 'load') === tr ? ' selected' : '') + '>' + tr + '</option>';
        }
        html += '</select></div>';
        html += '<div class="field-row"><label>Iterations</label><input class="field-input" value="' + escapeHtml(String(anim.iterations === undefined ? 1 : anim.iterations)) + '" onchange="updateAnimField(\\'iterations\\', this.value)"></div>';
        html += '</div>';

        html += '<div class="panel-group">';
        html += '<div class="panel-group-title">Keyframes (' + (anim.keyframes || []).length + ')</div>';
        html += '<div class="motion-playhead-row"><input type="range" min="0" max="100" value="0" id="motion-playhead" oninput="scrubMotion(this.value)" style="width:100%;"></div>';
        (anim.keyframes || []).forEach(function (kf, k) {
          html += '<div class="motion-kf-card">';
          html += '<div style="display:flex; gap:6px; align-items:center;">';
          html += '<input class="field-input" style="width:64px;" value="' + escapeHtml(String(kf.offset)) + '" onchange="setKeyframeOffset(' + k + ', this.value)">';
          html += '<button type="button" class="pb-btn" onclick="removeKeyframe(' + k + ')" title="Remove keyframe">−</button>';
          html += '</div>';
          const props = kf.properties || {};
          for (const p of Object.keys(props)) {
            html += '<div class="motion-kf-prop">';
            html += '<input class="field-input" value="' + escapeHtml(p) + '" onchange="renameKeyframeProp(' + k + ', \\'' + escapeHtml(p) + '\\', this.value)">';
            html += '<input class="field-input" value="' + escapeHtml(String(props[p])) + '" onchange="setKeyframePropValue(' + k + ', this)" data-kf-prop="' + escapeHtml(p) + '">';
            html += '</div>';
          }
          html += '<div style="display:flex; gap:4px; margin-top:4px;">';
          html += '<input class="field-input" id="motion-newprop-' + k + '" placeholder="property" style="flex:1;">';
          html += '<input class="field-input" id="motion-newval-' + k + '" placeholder="value" style="flex:1;">';
          html += '<button type="button" class="pb-btn" onclick="addKeyframeProp(' + k + ')">+</button>';
          html += '</div>';
          html += '</div>';
        });
        html += '<button type="button" class="pb-btn" style="margin-top:6px;" onclick="addKeyframe()">+ Add keyframe</button>';
        html += '</div>';

        html += '<div class="panel-group">';
        html += '<div class="panel-group-title">Preview</div>';
        html += '<pre class="motion-preview-code">' + escapeHtml(motionPreviewCss()) + '</pre>';
        html += '<button type="button" class="pb-btn" style="margin-top:6px;" onclick="applyMotionToSelection()" ' + (selectedId ? '' : 'disabled') + '>Enable on selected element</button>';
        html += '<button type="button" class="pb-btn primary" style="margin-top:6px;" onclick="saveMotion()">Save motion</button>';
        html += '</div>';
      }

      inspectorBody.innerHTML = html;
    }

    function selectAnimation(index) {
      selectedAnimIndex = index;
      renderMotionInspector();
    }

    function addAnimation() {
      let base = 'animation' + (motionDoc.animations.length + 1);
      motionDoc.animations.push({
        name: base,
        duration: '0.3s',
        delay: 0,
        easing: 'ease',
        iterations: 1,
        trigger: 'load',
        keyframes: [
          { offset: 0, properties: { opacity: 0 } },
          { offset: 1, properties: { opacity: 1 } }
        ]
      });
      selectedAnimIndex = motionDoc.animations.length - 1;
      renderMotionInspector();
    }

    function removeAnimation() {
      if (selectedAnimIndex < 0) return;
      motionDoc.animations.splice(selectedAnimIndex, 1);
      if (selectedAnimIndex >= motionDoc.animations.length) selectedAnimIndex = motionDoc.animations.length - 1;
      renderMotionInspector();
    }

    function updateAnimField(field, value) {
      const anim = motionDoc.animations[selectedAnimIndex];
      if (!anim) return;
      if (field === 'iterations') {
        anim.iterations = value === 'infinite' ? 'infinite' : (parseInt(value, 10) || 1);
      } else if (field === 'delay') {
        anim.delay = /^\d+$/.test(value) ? parseInt(value, 10) : value;
      } else if (field === 'duration') {
        anim.duration = /^\d+$/.test(value) ? parseInt(value, 10) : value;
      } else {
        anim[field] = value;
      }
      renderMotionInspector();
    }

    function addKeyframe() {
      const anim = motionDoc.animations[selectedAnimIndex];
      if (!anim) return;
      anim.keyframes = anim.keyframes || [];
      anim.keyframes.push({ offset: 0.5, properties: { opacity: 1 } });
      renderMotionInspector();
    }

    function removeKeyframe(k) {
      const anim = motionDoc.animations[selectedAnimIndex];
      if (!anim || !anim.keyframes) return;
      anim.keyframes.splice(k, 1);
      renderMotionInspector();
    }

    function setKeyframeOffset(k, value) {
      const anim = motionDoc.animations[selectedAnimIndex];
      if (!anim || !anim.keyframes[k]) return;
      const num = parseFloat(value);
      anim.keyframes[k].offset = !isNaN(num) && String(num) === String(value).trim() ? num : value;
      renderMotionInspector();
    }

    function setKeyframePropValue(k, el) {
      const anim = motionDoc.animations[selectedAnimIndex];
      if (!anim || !anim.keyframes[k] || !el) return;
      const prop = el.getAttribute ? el.getAttribute('data-kf-prop') : null;
      if (!prop) return;
      anim.keyframes[k].properties[prop] = el.value;
    }

    function renameKeyframeProp(k, oldName, newName) {
      const anim = motionDoc.animations[selectedAnimIndex];
      if (!anim || !anim.keyframes[k] || !newName || oldName === newName) return;
      const props = anim.keyframes[k].properties;
      const val = props[oldName];
      delete props[oldName];
      props[newName] = val;
      renderMotionInspector();
    }

    function addKeyframeProp(k) {
      const propEl = document.getElementById('motion-newprop-' + k);
      const valEl = document.getElementById('motion-newval-' + k);
      const anim = motionDoc.animations[selectedAnimIndex];
      if (!anim || !anim.keyframes[k] || !propEl || !valEl || !propEl.value) return;
      anim.keyframes[k].properties[propEl.value.trim()] = valEl.value;
      renderMotionInspector();
    }

    function scrubMotion(percent) {
      const anim = motionDoc.animations[selectedAnimIndex];
      if (!anim || !previewFrame) return;
      const duration = typeof anim.duration === 'number' ? anim.duration : (parseFloat(anim.duration) || 0.3) * 1000;
      const css = motionPreviewCss() + ' [data-nova-id] { animation: ' + motionKeyframesName(anim.name) + ' ' + duration + 'ms ' + (anim.easing || 'ease') + ' both; animation-delay: -' + (percent / 100 * duration) + 'ms; animation-play-state: paused; }';
      if (desktopPreview) {
        sendToPreview({ type: 'nova:motion_scrub', css: css });
        return;
      }
      const doc = previewFrame.contentDocument;
      if (!doc) return;
      let styleEl = doc.getElementById('__nova_motion_scrub');
      if (!styleEl) {
        styleEl = doc.createElement('style');
        styleEl.id = '__nova_motion_scrub';
        doc.head.appendChild(styleEl);
      }
      styleEl.textContent = css;
      if (motionPreviewTimer) clearTimeout(motionPreviewTimer);
      motionPreviewTimer = setTimeout(function () {
        if (styleEl && styleEl.parentNode) styleEl.parentNode.removeChild(styleEl);
      }, 2500);
    }

    function applyMotionToSelection() {
      const anim = motionDoc.animations[selectedAnimIndex];
      if (!anim || !selectedId) return;
      updateAttr('animation', anim.name);
    }

    async function saveMotion() {
      try {
        const res = await fetch('/__nova_api/motion', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ motion: motionDoc })
        });
        const data = await res.json();
        if (data && data.success && data.motion) {
          motionDoc = { animations: data.motion.animations || [] };
        }
      } catch (err) {
        console.error('Failed to save motion:', err);
      }
    }

    function renderTimelineInspector() {
      inspectorHeader.textContent = 'Step History & State Time-Travel';
      let html = '';

      // Controls Bar
      html += '<div class="timeline-controls-bar">';
      html += '<div class="timeline-ctrl-row">';
      html += '<button type="button" class="timeline-btn ' + (isTimelineRecording ? 'active' : '') + '" onclick="toggleTimelineRecording()" title="' + (isTimelineRecording ? 'Recording active mutations' : 'Recording paused') + '">';
      html += isTimelineRecording ? '<span class="rec-dot"></span> REC' : '<span style="color:var(--text-muted);">⏸ PAUSED</span>';
      html += '</button>';
      html += '<div style="display:flex; gap:4px;">';
      const isAtInitial = currentTimeTravelIndex === 0 || (currentTimeTravelIndex === -1 && stateTimeline.length <= 1);
      const isAtHead = currentTimeTravelIndex === -1 || currentTimeTravelIndex >= stateTimeline.length - 1;
      html += '<button type="button" class="timeline-btn" onclick="stepTimelineBack()" title="Step Backward" ' + (isAtInitial ? 'disabled' : '') + '>◀ Back</button>';
      html += '<button type="button" class="timeline-btn ' + (isTimelinePlaying ? 'active' : '') + '" onclick="toggleTimelinePlayback()" title="Play Timeline Forward">' + (isTimelinePlaying ? '⏸ Stop' : '▶ Play') + '</button>';
      html += '<button type="button" class="timeline-btn" onclick="stepTimelineForward()" title="Step Forward" ' + (isAtHead ? 'disabled' : '') + '>Next ▶</button>';
      html += '</div>';
      html += '</div>';

      // Scrubber slider
      const maxIdx = Math.max(0, stateTimeline.length - 1);
      const currVal = currentTimeTravelIndex === -1 ? maxIdx : currentTimeTravelIndex;
      html += '<div style="margin-top:4px;">';
      html += '<input type="range" class="timeline-scrubber" min="0" max="' + maxIdx + '" value="' + currVal + '" oninput="jumpToTimelineSnapshot(Number(this.value))" ' + (stateTimeline.length <= 1 ? 'disabled' : '') + ' />';
      html += '<div style="display:flex; justify-content:space-between; font-size:10px; color:var(--text-muted); margin-top:2px;">';
      html += '<span>Step 0 (Initial)</span>';
      html += '<span style="font-weight:600; color:var(--accent);">' + (currentTimeTravelIndex === -1 ? 'LIVE (Head)' : ('Step #' + currentTimeTravelIndex)) + '</span>';
      html += '<span>Step #' + maxIdx + '</span>';
      html += '</div>';
      html += '</div>';

      html += '<div class="timeline-ctrl-row" style="margin-top:6px;">';
      html += '<button type="button" class="timeline-btn" onclick="resetTimelineToInitial()" title="Reset to Initial Snapshot" ' + (stateTimeline.length <= 1 ? 'disabled' : '') + '>⏮ Reset Initial</button>';
      html += '<button type="button" class="timeline-btn" onclick="clearTimelineHistory()" title="Clear Timeline History" style="color:#f87171;">🗑 Clear</button>';
      html += '</div>';
      html += '</div>';

      // Stream of mutation cards
      if (stateTimeline.length === 0) {
        html += '<div class="empty-state">No state mutations recorded yet.<br>Click reactive buttons or mutate state to record.</div>';
      } else {
        html += '<div class="timeline-stream">';
        for (let i = stateTimeline.length - 1; i >= 0; i--) {
          const item = stateTimeline[i];
          const isCurrent = (currentTimeTravelIndex === -1 && i === stateTimeline.length - 1) || (currentTimeTravelIndex === i);
          const timeStr = item.timestamp ? new Date(item.timestamp).toLocaleTimeString() : '';
          html += '<div class="timeline-card ' + (isCurrent ? 'active' : '') + '" onclick="jumpToTimelineSnapshot(' + i + ')">';
          html += '<div class="timeline-card-header">';
          html += '<span class="timeline-step-badge">Step #' + item.step + '</span>';
          html += '<span style="font-size:10px; color:var(--text-muted);">' + timeStr + '</span>';
          html += '</div>';
          html += '<div style="font-size:11px; font-weight:600; color:var(--text-main); margin-bottom:2px;">' + escapeHtml(item.action || 'Mutation') + '</div>';
          if (item.key && item.key !== '*') {
            html += '<div style="font-size:10px; font-family:monospace; color:var(--text-muted);">';
            html += '<span class="timeline-diff-tag diff-del">' + escapeHtml(String(item.oldValue !== undefined ? item.oldValue : 'unset')) + '</span>';
            html += ' ➔ ';
            html += '<span class="timeline-diff-tag diff-add">' + escapeHtml(String(item.value)) + '</span>';
            html += ' (' + escapeHtml(item.key) + ')';
            html += '</div>';
          } else if (item.snapshot) {
            const keys = Object.keys(item.snapshot);
            html += '<div style="font-size:10px; color:var(--text-muted); font-family:monospace;">' + keys.length + ' state variables active</div>';
          }
          html += '</div>';
        }
        html += '</div>';
      }

      inspectorBody.innerHTML = html;
    }

    function jumpToTimelineSnapshot(index) {
      if (index < 0 || index >= stateTimeline.length) return;
      currentTimeTravelIndex = index;
      const targetSnapshot = stateTimeline[index].snapshot || {};
      // Rebuild state exactly from the snapshot: drop keys introduced after it.
      for (const k of Object.keys(liveState)) {
        if (!(k in targetSnapshot)) {
          delete liveState[k];
        }
      }
      for (const k in targetSnapshot) {
        liveState[k] = targetSnapshot[k];
      }
      sendToPreview({
        type: 'nova:time_travel',
        state: targetSnapshot
      });
      if (activeInspectorTab === 'timeline') {
        renderTimelineInspector();
      } else if (activeInspectorTab === 'state') {
        renderStateInspector();
      }
    }

    function stepTimelineBack() {
      const maxIdx = stateTimeline.length - 1;
      let target = currentTimeTravelIndex === -1 ? maxIdx - 1 : currentTimeTravelIndex - 1;
      if (target >= 0) {
        jumpToTimelineSnapshot(target);
      }
    }

    function stepTimelineForward() {
      const maxIdx = stateTimeline.length - 1;
      let target = currentTimeTravelIndex === -1 ? maxIdx : currentTimeTravelIndex + 1;
      if (target <= maxIdx) {
        jumpToTimelineSnapshot(target);
      }
    }

    function resetTimelineToInitial() {
      if (stateTimeline.length > 0) {
        jumpToTimelineSnapshot(0);
      }
    }

    function toggleTimelinePlayback() {
      if (isTimelinePlaying) {
        clearInterval(timelinePlaybackTimer);
        timelinePlaybackTimer = null;
        isTimelinePlaying = false;
        if (activeInspectorTab === 'timeline') renderTimelineInspector();
        return;
      }
      if (stateTimeline.length <= 1) return;
      isTimelinePlaying = true;
      let playIdx = currentTimeTravelIndex === -1 ? 0 : currentTimeTravelIndex;
      if (playIdx >= stateTimeline.length - 1) playIdx = 0;
      jumpToTimelineSnapshot(playIdx);
      if (activeInspectorTab === 'timeline') renderTimelineInspector();

      timelinePlaybackTimer = setInterval(() => {
        playIdx++;
        if (playIdx >= stateTimeline.length) {
          clearInterval(timelinePlaybackTimer);
          timelinePlaybackTimer = null;
          isTimelinePlaying = false;
          if (activeInspectorTab === 'timeline') renderTimelineInspector();
        } else {
          jumpToTimelineSnapshot(playIdx);
        }
      }, 700);
    }

    function toggleTimelineRecording() {
      isTimelineRecording = !isTimelineRecording;
      if (activeInspectorTab === 'timeline') renderTimelineInspector();
    }

    function clearTimelineHistory() {
      const currentSnap = Object.assign({}, liveState);
      stateTimeline = [{
        id: 'init_' + Date.now(),
        step: 0,
        key: '*',
        value: 'initial',
        oldValue: null,
        action: 'Baseline State',
        snapshot: currentSnap,
        timestamp: Date.now()
      }];
      currentTimeTravelIndex = -1;
      if (activeInspectorTab === 'timeline') renderTimelineInspector();
    }

    async function loadRoutes() {
      try {
        const res = await fetch('/__nova_api/routes');
        if (!res.ok) return;
        const data = await res.json();
        if (data.success && data.routes) {
          projectRoutes = data.routes;
          renderRoutePills();
        }
      } catch (err) {
        console.error('Failed to load routes:', err);
      }
    }

    function renderRoutePills() {
      if (!routePillsContainer) return;
      let html = '';
      for (const [r, file] of Object.entries(projectRoutes)) {
        const isActive = r === currentActiveRoute;
        html += '<button class="route-pill ' + (isActive ? 'active' : '') + '" onclick="switchRoute(this.dataset.route)" data-route="' + escapeHtml(r) + '">' + escapeHtml(r) + ' (' + escapeHtml(file) + ')</button>';
      }
      routePillsContainer.innerHTML = html;
    }

    function switchRoute(route) {
      currentActiveRoute = route;
      document.querySelectorAll('.route-pill').forEach(pill => {
        pill.classList.toggle('active', pill.getAttribute('data-route') === route);
      });
      if (desktopPreview) {
        sendToPreview({ type: 'nova:navigate', route: route });
      } else if (previewFrame) {
        previewFrame.src = route;
      }
      if (projectRoutes && projectRoutes[route]) {
        const file = projectRoutes[route];
        const base = file.replace(/\\.nv$/i, '').split('/').pop();
        if (typeof switchEditorComponent === 'function' && base) {
          switchEditorComponent(base);
        }
      }
    }

    async function promptNewRoute() {
      const routePath = prompt('Enter new route path (e.g. /about, /dashboard, /profile):', '/new-page');
      if (!routePath) return;
      const cleanRoute = routePath.trim();
      if (!cleanRoute.startsWith('/')) {
        alert('Route path must start with "/" (e.g. /about)');
        return;
      }
      const defaultName = cleanRoute.slice(1).replace(/[^a-zA-Z0-9]/g, '');
      const compName = (defaultName ? defaultName.charAt(0).toUpperCase() + defaultName.slice(1) : 'New') + 'Page';
      try {
        const res = await fetch('/__nova_api/routes', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ route: cleanRoute, componentName: compName })
        });
        const data = await res.json();
        if (data.success) {
          await loadRoutes();
          await loadProject();
          switchRoute(cleanRoute);
        } else {
          alert('Failed to create route: ' + (data.error || 'Unknown error'));
        }
      } catch (err) {
        alert('Error creating route: ' + (err.message || err));
      }
    }

    function mutateLiveState(key, rawVal, type) {
      if (!key || key === '__proto__' || key === 'constructor' || key === 'prototype') return;
      let val = rawVal;
      if (type === 'number') {
        val = Number(rawVal);
      } else if (type === 'boolean') {
        val = rawVal === true || rawVal === 'true';
      }
      liveState[key] = val;
      if (activeInspectorTab === 'state') {
        renderStateInspector();
      }
      sendToPreview({ type: 'nova:set_state', key: key, value: val });
    }

    function renderSelect(id, current, options, onchange) {
      let s = '<select class="field-select" onchange="' + onchange + '">';
      s += '<option value="">(default)</option>';
      for (const opt of options) {
        s += '<option value="' + opt + '"' + (current === opt ? ' selected' : '') + '>' + opt + '</option>';
      }
      s += '</select>';
      return s;
    }

    async function applyOp(op) {
      try {
        const res = await fetch('/__nova_api/operation', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(op)
        });
        const data = await res.json();
        if (data.success) {
          activeDoc = data.document;
          canUndo = data.canUndo;
          canRedo = data.canRedo;
          updateToolbar();
          updateMemoryBadge(data.memory);
          renderTree();
          renderInspector();
          if (!isEditorDirty && (currentViewMode === 'split' || currentViewMode === 'code')) {
            loadEditorSource();
          }
        }
      } catch (err) {
        console.error('Operation failed:', err);
      }
    }

    function updateAttr(key, value) {
      if (!selectedId) return;
      applyOp({ type: 'set_attribute', targetId: selectedId, key, value });
    }

    function updateStyle(property, value) {
      if (!selectedId) return;
      // When a breakpoint is active, style edits become per-breakpoint overrides
      // (e.g. md_padding), compiled to @media rules; otherwise they are base styles.
      const scoped = activeEditBreakpoint && activeEditBreakpoint !== 'base'
        ? activeEditBreakpoint + '_' + property
        : property;
      applyOp({ type: 'set_style', targetId: selectedId, property: scoped, value });
    }

    function deleteSelected() {
      if (!selectedId || selectedId === activeDoc?.id) return;
      const idToDelete = selectedId;
      selectedId = activeDoc.id;
      applyOp({ type: 'remove_child', targetId: idToDelete });
    }

    function findParentAndIndex(root, targetId) {
      if (!root || !root.children) return null;
      for (let i = 0; i < root.children.length; i++) {
        const child = root.children[i];
        if (child && child.id === targetId) {
          return { parent: root, index: i };
        }
        if (child && typeof child !== 'string') {
          const res = findParentAndIndex(child, targetId);
          if (res) return res;
        }
      }
      return null;
    }

    function isDescendant(parent, targetId) {
      if (!parent || !parent.children) return false;
      for (const child of parent.children) {
        if (!child || typeof child === 'string') continue;
        if (child.id === targetId) return true;
        if (isDescendant(child, targetId)) return true;
      }
      return false;
    }

    const STUDIO_BUILTIN_TAGS = new Set(['view', 'container', 'card', 'grid', 'section', 'nav', 'header', 'footer', 'main', 'aside', 'article', 'text', 'heading', 'link', 'button', 'label', 'input', 'textarea', 'select', 'option', 'list', 'item', 'form', 'image', 'video', 'audio', 'svg', 'table', 'row', 'cell']);

    function isContainerTag(tag) {
      return ['view', 'container', 'card', 'grid', 'section', 'nav', 'header', 'footer', 'main', 'aside', 'article', 'list', 'item', 'form', 'table', 'row', 'cell', 'select', 'label'].includes(String(tag || '').toLowerCase());
    }

    function createElementNode(type) {
      const lowerType = String(type).toLowerCase();
      const isDirective = lowerType === 'if' || lowerType === 'for';
      const isCustomComponent = /^[A-Z][a-zA-Z0-9_]*$/.test(type) && !STUDIO_BUILTIN_TAGS.has(lowerType) && !isDirective;
      const tag = isCustomComponent ? type : lowerType;
      const newId = (isCustomComponent ? tag.toLowerCase() : tag) + '_' + Math.random().toString(36).substring(2, 7);
      let child = { id: newId, tag, styles: {}, attributes: {}, children: [] };
      if (tag === 'text') {
        child.attributes.content = 'New Text';
        child.styles = { 'font-size': '14px', color: '#1e293b' };
      } else if (tag === 'heading') {
        child.attributes.content = 'Heading';
        child.styles = { 'font-size': '24px', 'font-weight': '700', color: '#0f172a' };
      } else if (tag === 'link') {
        child.attributes.href = 'https://example.com';
        child.attributes.content = 'Link text';
        child.styles = { color: '#2563eb', 'text-decoration': 'underline' };
      } else if (tag === 'button') {
        child.attributes.label = 'Click Me';
        child.styles = { padding: '8px 16px', background: '#3b82f6', color: '#ffffff', 'border-radius': '6px' };
      } else if (tag === 'view' || tag === 'container' || tag === 'section' || tag === 'nav' || tag === 'header' || tag === 'footer' || tag === 'main' || tag === 'aside' || tag === 'article') {
        child.styles = { display: 'flex', 'flex-direction': 'column', padding: '12px' };
      } else if (tag === 'card') {
        child.styles = { display: 'flex', 'flex-direction': 'column', padding: '16px', background: '#ffffff', 'border-radius': '8px', 'box-shadow': '0 1px 3px rgba(15,23,42,0.12)' };
      } else if (tag === 'grid') {
        child.styles = { display: 'grid', 'grid-template-columns': 'repeat(2, 1fr)', gap: '12px', padding: '12px' };
      } else if (tag === 'list') {
        child.styles = { display: 'flex', 'flex-direction': 'column', gap: '4px', padding: '12px' };
        child.children = [createElementNode('Item'), createElementNode('Item')];
      } else if (tag === 'item') {
        child.attributes.content = 'List item';
        child.styles = { 'font-size': '14px', color: '#1e293b' };
      } else if (tag === 'form') {
        child.styles = { display: 'flex', 'flex-direction': 'column', padding: '12px', gap: '8px' };
      } else if (tag === 'label') {
        child.attributes.content = 'Label';
        child.styles = { 'font-size': '13px', 'font-weight': '600', color: '#334155' };
      } else if (tag === 'input') {
        child.attributes.type = 'text';
        child.attributes.placeholder = 'Enter text...';
        child.styles = { padding: '8px 10px', border: '1px solid #cbd5e1', 'border-radius': '6px' };
      } else if (tag === 'textarea') {
        child.attributes.placeholder = 'Enter text...';
        child.attributes.rows = 4;
        child.styles = { padding: '8px 10px', border: '1px solid #cbd5e1', 'border-radius': '6px', 'min-height': '80px' };
      } else if (tag === 'select') {
        child.styles = { padding: '8px 10px', border: '1px solid #cbd5e1', 'border-radius': '6px' };
        child.children = [createElementNode('Option')];
      } else if (tag === 'option') {
        child.attributes.content = 'Option';
      } else if (tag === 'image') {
        child.attributes.src = 'https://images.unsplash.com/photo-1579546929518-9e396f3cc809?w=300';
        child.attributes.alt = 'Image Preview';
        child.styles = { width: '100%', 'border-radius': '6px' };
      } else if (tag === 'video' || tag === 'audio') {
        child.attributes.src = '';
        child.styles = { width: '100%', 'border-radius': '6px' };
      } else if (tag === 'svg') {
        child.attributes.viewBox = '0 0 24 24';
        child.styles = { width: '24px', height: '24px' };
      } else if (tag === 'table') {
        child.styles = { width: '100%', 'border-collapse': 'collapse' };
        child.children = [createElementNode('Row')];
      } else if (tag === 'row') {
        child.children = [createElementNode('Cell'), createElementNode('Cell')];
      } else if (tag === 'cell') {
        child.attributes.content = 'Cell';
        child.styles = { padding: '8px', border: '1px solid #e2e8f0', 'text-align': 'left' };
      } else if (tag === 'if') {
        child.attributes.condition = 'true';
        child.children = [{ id: 'text_' + Math.random().toString(36).substring(2, 7), tag: 'text', attributes: { content: 'Conditional Text' }, styles: {}, children: [] }];
      } else if (tag === 'for') {
        child.attributes.each = 'item';
        child.attributes.in = 'items';
        child.children = [{ id: 'text_' + Math.random().toString(36).substring(2, 7), tag: 'text', attributes: { content: '{item}' }, styles: {}, children: [] }];
      } else if (isCustomComponent) {
        child.styles = {};
        child.attributes = {};
        child.children = [];
      }
      return child;
    }

    function handleDropAction(drag, targetId, position) {
      if (!drag || !targetId || !activeDoc) return;
      if (drag.type === 'palette_insert') {
        const child = createElementNode(drag.elementType);
        if (position === 'inside') {
          const targetNode = findNode(activeDoc, targetId);
          const tag = (targetNode?.tag || targetNode?.type || '').toLowerCase();
          const isContainer = targetId === activeDoc.id || isContainerTag(tag) || /^[A-Z]/.test(targetNode?.tag || '');
          const pId = isContainer ? targetId : (findParentAndIndex(activeDoc, targetId)?.parent.id || activeDoc.id);
          applyOp({ type: 'insert_child', parentId: pId, child });
        } else {
          const targetInfo = findParentAndIndex(activeDoc, targetId);
          if (targetInfo) {
            const insertIdx = position === 'before' ? targetInfo.index : targetInfo.index + 1;
            applyOp({ type: 'insert_child', parentId: targetInfo.parent.id, child, index: insertIdx });
          } else {
            applyOp({ type: 'insert_child', parentId: activeDoc.id, child });
          }
        }
        selectedId = child.id;
      } else if (drag.type === 'node_move') {
        const movedId = drag.nodeId;
        if (!movedId || movedId === targetId || movedId === activeDoc.id) return;
        const targetNode = findNode(activeDoc, targetId);
        const movedNode = findNode(activeDoc, movedId);
        if (!targetNode || !movedNode) return;
        if (isDescendant(movedNode, targetId)) return;

        if (position === 'inside') {
          const newIndex = targetNode.children ? targetNode.children.length : 0;
          applyOp({ type: 'move_node', targetId: movedId, newParentId: targetId, newIndex });
        } else {
          const targetInfo = findParentAndIndex(activeDoc, targetId);
          if (!targetInfo) return;
          const movedInfo = findParentAndIndex(activeDoc, movedId);
          let newIndex;
          if (movedInfo && movedInfo.parent.id === targetInfo.parent.id) {
            if (movedInfo.index < targetInfo.index) {
              newIndex = position === 'before' ? targetInfo.index - 1 : targetInfo.index;
            } else {
              newIndex = position === 'before' ? targetInfo.index : targetInfo.index + 1;
            }
          } else {
            newIndex = position === 'before' ? targetInfo.index : targetInfo.index + 1;
          }
          applyOp({ type: 'move_node', targetId: movedId, newParentId: targetInfo.parent.id, newIndex });
        }
        selectedId = movedId;
      }
    }

    function insertElement(type) {
      if (!activeDoc) return;
      let parentId = selectedId || activeDoc.id;
      let parent = findNode(activeDoc, parentId);
      const parentTag = (parent?.tag || parent?.type || '').toLowerCase();
      if (!parent || (!isContainerTag(parentTag) && parentTag !== 'component')) {
        parentId = activeDoc.id;
      }
      const child = createElementNode(type);
      applyOp({ type: 'insert_child', parentId, child });
      selectedId = child.id;
    }

    // ------------------------------------------------------------------
    // Component library (drop-in page sections)
    // ------------------------------------------------------------------
    let libraryEntries = [];
    let libraryLoaded = false;

    async function loadLibrary() {
      if (libraryLoaded) return;
      libraryLoaded = true;
      try {
        const res = await fetch('/__nova_api/snippets');
        if (!res.ok) return;
        const data = await res.json();
        if (data && data.success && Array.isArray(data.snippets)) {
          libraryEntries = data.snippets;
          const section = document.getElementById('library-section');
          if (section) section.style.display = '';
          renderLibraryGrid('');
        }
      } catch (err) {}
    }

    function toggleLibrarySection() {
      const toggle = document.getElementById('library-toggle');
      const content = document.getElementById('library-content');
      if (!toggle || !content) return;
      const hidden = content.style.display === 'none';
      content.style.display = hidden ? '' : 'none';
      toggle.textContent = (hidden ? '▾ ' : '▸ ') + 'Library';
      loadLibrary();
    }

    function renderLibraryGrid(query) {
      const grid = document.getElementById('library-grid');
      if (!grid) return;
      const q = String(query || '').toLowerCase();
      grid.innerHTML = '';
      let shown = 0;
      libraryEntries.forEach(function (entry) {
        if (q && String(entry.name).toLowerCase().indexOf(q) === -1 && String(entry.category).toLowerCase().indexOf(q) === -1) return;
        shown++;
        const btn = document.createElement('button');
        btn.className = 'palette-btn';
        btn.title = entry.category + ' — click to insert';
        btn.textContent = '+ ' + entry.name;
        btn.onclick = function () { insertLibrarySnippet(entry.name); };
        grid.appendChild(btn);
      });
      if (!shown) {
        const empty = document.createElement('div');
        empty.className = 'empty-state';
        empty.textContent = 'No matching snippets';
        grid.appendChild(empty);
      }
    }

    async function insertLibrarySnippet(name) {
      if (!activeDoc) return;
      try {
        const res = await fetch('/__nova_api/snippet', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: name })
        });
        if (!res.ok) { showMediaToast('Snippet not found in library', true); return; }
        const data = await res.json();
        if (!data || !data.success || !data.node) { showMediaToast('Snippet failed to insert', true); return; }
        let parentId = selectedId || activeDoc.id;
        let parent = findNode(activeDoc, parentId);
        const parentTag = (parent?.tag || parent?.type || '').toLowerCase();
        if (!parent || (!isContainerTag(parentTag) && parentTag !== 'component')) {
          parentId = activeDoc.id;
        }
        await applyOp({ type: 'insert_child', parentId: parentId, child: data.node });
        selectedId = data.node.id;
        showMediaToast('Inserted ' + name);
      } catch (err) {
        showMediaToast('Snippet failed to insert', true);
      }
    }

    // ------------------------------------------------------------------
    // Media context menu (right-click on a canvas element)
    // ------------------------------------------------------------------
    let mediaMenuEl = null;
    let mediaToastEl = null;

    function hideMediaMenu() {
      if (mediaMenuEl && mediaMenuEl.parentNode) mediaMenuEl.parentNode.removeChild(mediaMenuEl);
      mediaMenuEl = null;
    }

    function showMediaToast(message, isError) {
      if (mediaToastEl && mediaToastEl.parentNode) mediaToastEl.parentNode.removeChild(mediaToastEl);
      const t = document.createElement('div');
      t.textContent = String(message);
      t.style.cssText = 'position:fixed;bottom:20px;left:50%;transform:translateX(-50%);z-index:1000001;padding:10px 16px;border-radius:8px;font-size:13px;font-family:-apple-system,BlinkMacSystemFont,Segoe UI,sans-serif;color:#f8fafc;background:' + (isError ? '#b91c1c' : '#1e293b') + ';border:1px solid ' + (isError ? '#ef4444' : '#334155') + ';box-shadow:0 10px 30px rgba(0,0,0,0.5);';
      document.body.appendChild(t);
      mediaToastEl = t;
      window.setTimeout(function () {
        if (mediaToastEl === t && t.parentNode) t.parentNode.removeChild(t);
        if (mediaToastEl === t) mediaToastEl = null;
      }, 3200);
    }

    function mediaMenuDivider() {
      const d = document.createElement('div');
      d.style.cssText = 'height:1px;background:#334155;margin:4px 0;';
      return d;
    }

    function mediaMenuButton(label, onClick, disabled) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = label;
      btn.style.cssText = 'display:block;width:100%;text-align:left;padding:7px 16px;background:transparent;border:none;font-size:13px;white-space:nowrap;font-family:inherit;color:' + (disabled ? '#64748b' : '#e2e8f0') + ';cursor:' + (disabled ? 'not-allowed' : 'pointer') + ';';
      if (disabled) {
        btn.disabled = true;
      } else {
        btn.addEventListener('mouseenter', function () { btn.style.background = '#334155'; });
        btn.addEventListener('mouseleave', function () { btn.style.background = 'transparent'; });
        btn.addEventListener('click', function (ev) {
          ev.preventDefault();
          ev.stopPropagation();
          hideMediaMenu();
          onClick();
        });
      }
      return btn;
    }

    function showMediaMenu(nodeId, clientX, clientY, meta) {
      hideMediaMenu();
      const node = activeDoc ? findNode(activeDoc, nodeId) : null;
      const tag = node ? String(node.tag || node.type || '').toLowerCase() : '';
      const src = node && node.attributes && typeof node.attributes.src === 'string' ? node.attributes.src : '';
      const menu = document.createElement('div');
      menu.id = '__nova_media_menu';
      menu.style.cssText = 'position:fixed;z-index:1000000;min-width:230px;background:#1e293b;border:1px solid #334155;border-radius:8px;padding:6px 0;box-shadow:0 10px 30px rgba(0,0,0,0.5);font-family:-apple-system,BlinkMacSystemFont,Segoe UI,sans-serif;';
      const title = document.createElement('div');
      title.textContent = tag ? ('<' + tag + '>') : 'element';
      title.style.cssText = 'padding:4px 16px 8px;color:#94a3b8;font-size:11px;text-transform:uppercase;letter-spacing:0.04em;border-bottom:1px solid #334155;margin-bottom:4px;';
      menu.appendChild(title);

      if (tag === 'image') {
        menu.appendChild(mediaMenuButton(src ? 'Optimize image...' : 'Optimize image (no source)', function () {
          openImageDialog(nodeId, src);
        }, !src));
        menu.appendChild(mediaMenuButton(src ? 'Convert to AVIF' : 'Convert to AVIF (no source)', function () {
          optimizeImage(nodeId, src, 'avif');
        }, !src));
        menu.appendChild(mediaMenuButton(src ? 'Image info' : 'Image info (no source)', function () {
          showImageInfo(src);
        }, !src));
        menu.appendChild(mediaMenuDivider());
      }

      if (tag === 'video') {
        const at = meta && typeof meta.currentTime === 'number' ? meta.currentTime : 0;
        menu.appendChild(mediaMenuButton(src ? ('Extract frame as image @ ' + at.toFixed(2) + 's') : 'Extract frame as image (no source)', function () {
          extractFrameFromVideo(nodeId, src, at);
        }, !src));
        menu.appendChild(mediaMenuButton('Trim / Crop / Convert...', function () {
          openMediaDialog(nodeId, src, meta && typeof meta.duration === 'number' ? meta.duration : 0);
        }, !src));
        menu.appendChild(mediaMenuDivider());
      }

      if (tag === 'audio') {
        menu.appendChild(mediaMenuButton(src ? 'Convert / Trim audio...' : 'Convert / Trim audio (no source)', function () {
          openAudioDialog(nodeId, src, meta && typeof meta.duration === 'number' ? meta.duration : 0);
        }, !src));
        menu.appendChild(mediaMenuDivider());
      }

      // The text and the sections can be animated, from the right-click menu.
      if (tag === 'text' || tag === 'heading' || tag === 'link' || tag === 'badge') {
        menu.appendChild(mediaMenuButton('Animate the text...', function () {
          openAnimateDialog(nodeId, 'the text');
        }));
      }
      if (tag === 'section' || tag === 'card' || tag === 'view' || tag === 'container' ||
          tag === 'article' || tag === 'main' || tag === 'aside' || tag === 'header' ||
          tag === 'footer' || tag === 'nav' || tag === 'grid') {
        menu.appendChild(mediaMenuButton('Animate the section...', function () {
          openAnimateDialog(nodeId, 'the section');
        }));
        menu.appendChild(mediaMenuButton('Gradient...', function () {
          openDesignPanel();
        }));
        menu.appendChild(mediaMenuDivider());
      }
      menu.appendChild(mediaMenuButton('Duplicate', function () { duplicateNodeById(nodeId); }));
      menu.appendChild(mediaMenuButton('Delete', function () {
        if (!activeDoc || nodeId === activeDoc.id) return;
        selectedId = activeDoc.id;
        applyOp({ type: 'remove_child', targetId: nodeId });
      }));
      menu.appendChild(mediaMenuButton('Copy ID', function () {
        try { if (navigator.clipboard) navigator.clipboard.writeText(nodeId); } catch (err) {}
      }));

      document.body.appendChild(menu);
      const maxX = Math.max(8, window.innerWidth - menu.offsetWidth - 8);
      const maxY = Math.max(8, window.innerHeight - menu.offsetHeight - 8);
      menu.style.left = Math.max(8, Math.min(clientX, maxX)) + 'px';
      menu.style.top = Math.max(8, Math.min(clientY, maxY)) + 'px';
      mediaMenuEl = menu;
    }

    function cloneNodeWithFreshIds(node) {
      const clone = {
        tag: node.tag || node.type || 'view',
        attributes: Object.assign({}, node.attributes || {}),
        styles: Object.assign({}, node.styles || {}),
        children: []
      };
      if (Array.isArray(node.children)) {
        for (const child of node.children) {
          if (child && typeof child !== 'string') clone.children.push(cloneNodeWithFreshIds(child));
        }
      }
      return clone;
    }

    function duplicateNodeById(nodeId) {
      if (!activeDoc) return;
      const node = findNode(activeDoc, nodeId);
      if (!node || nodeId === activeDoc.id) return;
      const info = findParentAndIndex(activeDoc, nodeId);
      const clone = cloneNodeWithFreshIds(node);
      if (info) {
        applyOp({ type: 'insert_child', parentId: info.parent.id, child: clone, index: info.index + 1 });
      } else {
        applyOp({ type: 'insert_child', parentId: activeDoc.id, child: clone });
      }
    }

    async function extractFrameFromVideo(nodeId, src, at) {
      if (!src) { showMediaToast('This video has no source path.', true); return; }
      showMediaToast('Extracting frame at ' + at.toFixed(2) + 's...');
      try {
        const res = await fetch('/__nova_api/media/extract-frame', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sourcePath: src, timeSec: at, format: 'jpg' })
        });
        const data = await res.json();
        if (!data || !data.success) { showMediaToast('Extract failed: ' + ((data && data.error) || 'unknown error'), true); return; }
        const asset = data.asset;
        const child = { tag: 'image', attributes: { src: asset.path, alt: 'Extracted frame' }, styles: { width: '100%', 'border-radius': '6px' }, children: [] };
        const info = findParentAndIndex(activeDoc, nodeId);
        if (info) {
          await applyOp({ type: 'insert_child', parentId: info.parent.id, child: child, index: info.index + 1 });
        } else if (activeDoc) {
          await applyOp({ type: 'insert_child', parentId: activeDoc.id, child: child });
        }
        showMediaToast('Saved ' + asset.path);
      } catch (err) {
        showMediaToast('Extract failed: ' + (err && err.message ? err.message : String(err)), true);
      }
    }

    async function optimizeImage(nodeId, src, format, options) {
      if (!src) { showMediaToast('This image has no source path.', true); return; }
      const opts = options || {};
      showMediaToast('Optimizing image (' + format + ')...');
      try {
        const res = await fetch('/__nova_api/media/image-ladder', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            sourcePath: src,
            format: format,
            crop: opts.crop,
            widths: opts.widths,
            quality: opts.quality
          })
        });
        const data = await res.json();
        if (!data || !data.success) { showMediaToast('Optimize failed: ' + ((data && data.error) || 'unknown error'), true); return; }
        const ladder = data.ladder || {};
        const variants = (ladder.variants || []).filter(function (v) { return v && v.format === format; });
        if (!variants.length) { showMediaToast('No variant was produced.', true); return; }
        variants.sort(function (a, b) { return b.width - a.width; });
        const best = variants[0];
        applyOp({ type: 'set_attribute', targetId: nodeId, key: 'src', value: best.path });
        // The intrinsic size, so the page does not jump when the new file
        // arrives (a cropped image has a different ratio than the source).
        applyOp({ type: 'set_attribute', targetId: nodeId, key: 'width', value: String(best.width) });
        applyOp({ type: 'set_attribute', targetId: nodeId, key: 'height', value: String(best.height) });
        const srcset = ladder.srcset ? ladder.srcset[format] : '';
        if (srcset) applyOp({ type: 'set_attribute', targetId: nodeId, key: 'srcset', value: srcset });
        applyOp({ type: 'set_attribute', targetId: nodeId, key: 'sizes', value: '100vw' });
        if (ladder.lqip) {
          applyOp({ type: 'set_style', targetId: nodeId, property: 'background-image', value: 'url(' + ladder.lqip + ')' });
          applyOp({ type: 'set_style', targetId: nodeId, property: 'background-size', value: 'cover' });
        }
        const total = variants.reduce(function (sum, v) { return sum + (v.bytes || 0); }, 0);
        showMediaToast('Optimized to ' + format + ': ' + best.path + ' (' + Math.round(total / 1024) + ' kB, ' + ladder.width + 'x' + ladder.height + ')');
      } catch (err) {
        showMediaToast('Optimize failed: ' + (err && err.message ? err.message : String(err)), true);
      }
    }


    // ---- The image dialog (the image counterpart of the video dialog) ----

    function openImageDialog(nodeId, src) {
      if (!src) { showMediaToast('This image has no source path.', true); return; }
      const existing = document.getElementById('__nova_media_dialog');
      if (existing && existing.parentNode) existing.parentNode.removeChild(existing);

      const backdrop = document.createElement('div');
      backdrop.id = '__nova_media_dialog';
      backdrop.style.cssText = 'position:fixed;top:0;left:0;right:0;bottom:0;z-index:1000002;background:rgba(2,6,23,0.6);display:flex;align-items:center;justify-content:center;font-family:-apple-system,BlinkMacSystemFont,Segoe UI,sans-serif;';

      const panel = document.createElement('div');
      panel.style.cssText = 'width:460px;max-width:92vw;max-height:90vh;overflow:auto;background:#1e293b;border:1px solid #334155;border-radius:12px;padding:20px;box-shadow:0 20px 60px rgba(0,0,0,0.6);color:#e2e8f0;';

      const close = function () {
        if (backdrop.parentNode) backdrop.parentNode.removeChild(backdrop);
      };

      const heading = document.createElement('h3');
      heading.textContent = 'Image: Optimize / Crop / Convert';
      heading.style.cssText = 'margin:0 0 12px;font-size:15px;font-weight:600;';
      panel.appendChild(heading);

      const preview = document.createElement('img');
      preview.src = previewUrlForSrc(src);
      preview.alt = 'The image being edited';
      preview.style.cssText = 'width:100%;max-height:220px;object-fit:contain;border-radius:8px;background:#0f172a;margin-bottom:6px;';
      panel.appendChild(preview);

      const formatSelect = document.createElement('select');
      formatSelect.style.cssText = 'background:#0f172a;border:1px solid #334155;border-radius:6px;color:#e2e8f0;padding:4px 8px;font-size:13px;';
      ['webp', 'avif', 'jpeg', 'png'].forEach(function (f) {
        const opt = document.createElement('option');
        opt.value = f;
        opt.textContent = f;
        formatSelect.appendChild(opt);
      });
      panel.appendChild(mediaDialogField('Output format', formatSelect));

      panel.appendChild(mediaSectionTitle('Resize (px)'));
      const widthInput = mediaNumberInput(0, 0, undefined, 1);
      panel.appendChild(mediaDialogField('Max width (0 = keep)', widthInput));

      panel.appendChild(mediaSectionTitle('Crop (px)'));
      const cropX = mediaNumberInput(0, 0);
      const cropY = mediaNumberInput(0, 0);
      const cropW = mediaNumberInput(0, 1);
      const cropH = mediaNumberInput(0, 1);
      panel.appendChild(mediaDialogField('X', cropX));
      panel.appendChild(mediaDialogField('Y', cropY));
      panel.appendChild(mediaDialogField('Width', cropW));
      panel.appendChild(mediaDialogField('Height', cropH));

      panel.appendChild(mediaSectionTitle('Quality'));
      const qualityInput = mediaNumberInput(80, 1, 100, 1);
      panel.appendChild(mediaDialogField('Quality (1-100)', qualityInput));

      const applyBtn = mediaDialogButton('Optimize & apply');
      applyBtn.addEventListener('click', function () {
        const options = { quality: Number(qualityInput.value) };
        const maxWidth = Number(widthInput.value);
        if (maxWidth > 0) options.widths = [maxWidth];
        const cw = Number(cropW.value);
        const ch = Number(cropH.value);
        if (cw > 0 && ch > 0) {
          options.crop = { x: Number(cropX.value), y: Number(cropY.value), w: cw, h: ch };
        }
        optimizeImage(nodeId, src, formatSelect.value, options);
        close();
      });
      panel.appendChild(applyBtn);

      backdrop.appendChild(panel);
      document.body.appendChild(backdrop);
      backdrop.addEventListener('click', function (ev) { if (ev.target === backdrop) close(); });
    }

    async function showImageInfo(src) {
      if (!src) { showMediaToast('This image has no source path.', true); return; }
      showMediaToast('Reading the image...');
      try {
        const res = await fetch('/__nova_api/media/image-info', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sourcePath: src })
        });
        const data = await res.json();
        if (!data || !data.success) { showMediaToast('Info failed: ' + ((data && data.error) || 'unknown error'), true); return; }
        const info = data.info || {};
        const existing = document.getElementById('__nova_media_dialog');
        if (existing && existing.parentNode) existing.parentNode.removeChild(existing);
        const backdrop = document.createElement('div');
        backdrop.id = '__nova_media_dialog';
        backdrop.style.cssText = 'position:fixed;top:0;left:0;right:0;bottom:0;z-index:1000002;background:rgba(2,6,23,0.6);display:flex;align-items:center;justify-content:center;font-family:-apple-system,BlinkMacSystemFont,Segoe UI,sans-serif;';
        const panel = document.createElement('div');
        panel.style.cssText = 'width:400px;max-width:92vw;background:#1e293b;border:1px solid #334155;border-radius:12px;padding:20px;box-shadow:0 20px 60px rgba(0,0,0,0.6);color:#e2e8f0;';
        const close = function () { if (backdrop.parentNode) backdrop.parentNode.removeChild(backdrop); };
        const heading = document.createElement('h3');
        heading.textContent = 'Image info';
        heading.style.cssText = 'margin:0 0 12px;font-size:15px;font-weight:600;';
        panel.appendChild(heading);
        const rows = [
          ['Source', src],
          ['Size', info.width + ' x ' + info.height],
          ['Format', info.format || 'unknown'],
          ['Alpha', info.hasAlpha ? 'yes' : 'no'],
          ['File size', Math.round((info.bytes || 0) / 1024) + ' kB']
        ];
        rows.forEach(function (row) {
          const line = document.createElement('div');
          line.style.cssText = 'display:flex;justify-content:space-between;gap:12px;padding:5px 0;border-bottom:1px solid #1e293b;font-size:13px;';
          const key = document.createElement('span');
          key.textContent = row[0];
          key.style.cssText = 'color:#94a3b8;';
          const value = document.createElement('span');
          value.textContent = String(row[1]);
          value.style.cssText = 'font-weight:600;text-align:right;word-break:break-all;';
          line.appendChild(key);
          line.appendChild(value);
          panel.appendChild(line);
        });
        const closeBtn = mediaDialogButton('Close');
        closeBtn.addEventListener('click', close);
        panel.appendChild(closeBtn);
        backdrop.appendChild(panel);
        document.body.appendChild(backdrop);
        backdrop.addEventListener('click', function (ev) { if (ev.target === backdrop) close(); });
      } catch (err) {
        showMediaToast('Info failed: ' + (err && err.message ? err.message : String(err)), true);
      }
    }


    // ---- Animate an element (the text, a section, anything) ----

    function openAnimateDialog(nodeId, kindLabel) {
      fetch('/__nova_api/motion')
        .then(function (res) { return res.json(); })
        .then(function (data) {
          const motion = (data && data.motion) || { animations: [] };
          const animations = motion.animations || [];
          if (!animations.length) {
            showMediaToast('No animations yet - add one in the Motion tab.', true);
            return;
          }
          const existing = document.getElementById('__nova_media_dialog');
          if (existing && existing.parentNode) existing.parentNode.removeChild(existing);

          const backdrop = document.createElement('div');
          backdrop.id = '__nova_media_dialog';
          backdrop.style.cssText = 'position:fixed;top:0;left:0;right:0;bottom:0;z-index:1000002;background:rgba(2,6,23,0.6);display:flex;align-items:center;justify-content:center;font-family:-apple-system,BlinkMacSystemFont,Segoe UI,sans-serif;';

          const panel = document.createElement('div');
          panel.style.cssText = 'width:420px;max-width:92vw;background:#1e293b;border:1px solid #334155;border-radius:12px;padding:20px;box-shadow:0 20px 60px rgba(0,0,0,0.6);color:#e2e8f0;';

          const close = function () {
            if (backdrop.parentNode) backdrop.parentNode.removeChild(backdrop);
          };

          const heading = document.createElement('h3');
          heading.textContent = 'Animate ' + kindLabel;
          heading.style.cssText = 'margin:0 0 12px;font-size:15px;font-weight:600;';
          panel.appendChild(heading);

          const select = document.createElement('select');
          select.style.cssText = 'width:100%;background:#0f172a;border:1px solid #334155;border-radius:6px;color:#e2e8f0;padding:6px 8px;font-size:13px;';
          animations.forEach(function (anim) {
            const opt = document.createElement('option');
            opt.value = anim.name;
            opt.textContent = anim.name + '  (' + (anim.trigger || 'load') + ')';
            select.appendChild(opt);
          });
          panel.appendChild(mediaDialogField('Animation', select));

          const applyBtn = mediaDialogButton('Apply');
          applyBtn.addEventListener('click', function () {
            applyOp({ type: 'set_attribute', targetId: nodeId, key: 'animation', value: select.value });
            close();
          });
          panel.appendChild(applyBtn);

          const clearBtn = mediaDialogButton('Clear the animation');
          clearBtn.addEventListener('click', function () {
            applyOp({ type: 'set_attribute', targetId: nodeId, key: 'animation', value: '' });
            close();
          });
          panel.appendChild(clearBtn);

          backdrop.appendChild(panel);
          document.body.appendChild(backdrop);
          backdrop.addEventListener('click', function (ev) { if (ev.target === backdrop) close(); });
        })
        .catch(function (err) {
          showMediaToast('Could not load the animations: ' + (err && err.message ? err.message : String(err)), true);
        });
    }

    function previewUrlForSrc(src) {
      if (src.indexOf('http:') === 0 || src.indexOf('https:') === 0 || src.indexOf('data:') === 0 || src.indexOf('blob:') === 0 || src.charAt(0) === '/') {
        return src;
      }
      return '/' + (src.indexOf('./') === 0 ? src.slice(2) : src);
    }

    function mediaSectionTitle(text) {
      const el = document.createElement('div');
      el.textContent = text;
      el.style.cssText = 'margin:14px 0 4px;font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:0.06em;color:#94a3b8;border-top:1px solid #334155;padding-top:10px;';
      return el;
    }

    function mediaDialogField(labelText, inputEl) {
      const row = document.createElement('div');
      row.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:10px;margin:6px 0;font-size:13px;color:#cbd5e1;';
      const span = document.createElement('span');
      span.textContent = labelText;
      row.appendChild(span);
      row.appendChild(inputEl);
      return row;
    }

    function mediaNumberInput(value, min, max, step) {
      const input = document.createElement('input');
      input.type = 'number';
      input.value = String(value);
      if (min !== undefined) input.min = String(min);
      if (max !== undefined) input.max = String(max);
      if (step !== undefined) input.step = String(step);
      input.style.cssText = 'width:110px;background:#0f172a;border:1px solid #334155;border-radius:6px;color:#e2e8f0;padding:4px 8px;font-size:13px;';
      return input;
    }

    function mediaDialogButton(label) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = label;
      btn.style.cssText = 'margin-top:10px;width:100%;padding:8px;background:#2563eb;border:none;border-radius:6px;color:#fff;font-size:13px;font-weight:600;cursor:pointer;';
      return btn;
    }

    async function runMediaOp(url, payload, onDone) {
      showMediaToast('Processing...');
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload)
        });
        const data = await res.json();
        if (!data || !data.success) {
          showMediaToast('Failed: ' + ((data && data.error) || 'unknown error'), true);
          return;
        }
        showMediaToast('Saved ' + data.asset.path);
        if (onDone) onDone(data.asset);
      } catch (err) {
        showMediaToast('Failed: ' + (err && err.message ? err.message : String(err)), true);
      }
    }

    function insertResultVideoAfter(nodeId, asset) {
      const child = {
        tag: 'video',
        attributes: { src: asset.path, controls: 'true' },
        styles: { width: '100%', 'border-radius': '6px' },
        children: []
      };
      const info = findParentAndIndex(activeDoc, nodeId);
      if (info) {
        applyOp({ type: 'insert_child', parentId: info.parent.id, child: child, index: info.index + 1 });
      } else if (activeDoc) {
        applyOp({ type: 'insert_child', parentId: activeDoc.id, child: child });
      }
    }

    function openMediaDialog(nodeId, src, duration) {
      if (!src) { showMediaToast('This element has no source path.', true); return; }
      const existing = document.getElementById('__nova_media_dialog');
      if (existing && existing.parentNode) existing.parentNode.removeChild(existing);

      const backdrop = document.createElement('div');
      backdrop.id = '__nova_media_dialog';
      backdrop.style.cssText = 'position:fixed;top:0;left:0;right:0;bottom:0;z-index:1000002;background:rgba(2,6,23,0.6);display:flex;align-items:center;justify-content:center;font-family:-apple-system,BlinkMacSystemFont,Segoe UI,sans-serif;';

      const panel = document.createElement('div');
      panel.style.cssText = 'width:460px;max-width:92vw;max-height:90vh;overflow:auto;background:#1e293b;border:1px solid #334155;border-radius:12px;padding:20px;box-shadow:0 20px 60px rgba(0,0,0,0.6);color:#e2e8f0;';

      const close = function () {
        if (backdrop.parentNode) backdrop.parentNode.removeChild(backdrop);
      };

      const heading = document.createElement('h3');
      heading.textContent = 'Video: Trim / Crop / Convert';
      heading.style.cssText = 'margin:0 0 12px;font-size:15px;font-weight:600;';
      panel.appendChild(heading);

      const preview = document.createElement('video');
      preview.src = previewUrlForSrc(src);
      preview.controls = true;
      preview.style.cssText = 'width:100%;border-radius:8px;background:#000;margin-bottom:6px;max-height:240px;';
      panel.appendChild(preview);

      const presetSelect = document.createElement('select');
      presetSelect.style.cssText = 'background:#0f172a;border:1px solid #334155;border-radius:6px;color:#e2e8f0;padding:4px 8px;font-size:13px;';
      ['mp4', 'webm'].forEach(function (p) {
        const opt = document.createElement('option');
        opt.value = p;
        opt.textContent = p;
        presetSelect.appendChild(opt);
      });
      panel.appendChild(mediaDialogField('Output format', presetSelect));

      // ---- Trim ----
      panel.appendChild(mediaSectionTitle('Trim'));
      const startInput = mediaNumberInput(0, 0, duration || undefined, 0.1);
      const durationInput = mediaNumberInput(duration ? Number(duration.toFixed(2)) : 5, 0.1, undefined, 0.1);
      panel.appendChild(mediaDialogField('Start (s)', startInput));
      panel.appendChild(mediaDialogField('Duration (s)', durationInput));
      const trimBtn = mediaDialogButton('Trim & insert');
      trimBtn.addEventListener('click', function () {
        runMediaOp('/__nova_api/media/trim', {
          sourcePath: src,
          startSec: Number(startInput.value),
          durationSec: Number(durationInput.value),
          preset: presetSelect.value
        }, function (asset) { insertResultVideoAfter(nodeId, asset); close(); });
      });
      panel.appendChild(trimBtn);

      // ---- Crop ----
      panel.appendChild(mediaSectionTitle('Crop (px)'));
      const cropX = mediaNumberInput(0, 0);
      const cropY = mediaNumberInput(0, 0);
      const cropW = mediaNumberInput(0, 1);
      const cropH = mediaNumberInput(0, 1);
      panel.appendChild(mediaDialogField('X', cropX));
      panel.appendChild(mediaDialogField('Y', cropY));
      panel.appendChild(mediaDialogField('Width', cropW));
      panel.appendChild(mediaDialogField('Height', cropH));
      const cropBtn = mediaDialogButton('Crop & insert');
      cropBtn.addEventListener('click', function () {
        runMediaOp('/__nova_api/media/crop', {
          sourcePath: src,
          crop: { x: Number(cropX.value), y: Number(cropY.value), w: Number(cropW.value), h: Number(cropH.value) },
          preset: presetSelect.value
        }, function (asset) { insertResultVideoAfter(nodeId, asset); close(); });
      });
      panel.appendChild(cropBtn);

      // ---- Convert ----
      panel.appendChild(mediaSectionTitle('Convert / resize'));
      const crfInput = mediaNumberInput(28, 0, 51, 1);
      const widthInput = mediaNumberInput(0, 0, undefined, 2);
      panel.appendChild(mediaDialogField('Quality (CRF)', crfInput));
      panel.appendChild(mediaDialogField('Width px (0 = keep)', widthInput));
      const convertBtn = mediaDialogButton('Convert & insert');
      convertBtn.addEventListener('click', function () {
        const payload = { sourcePath: src, preset: presetSelect.value, crf: Number(crfInput.value) };
        const w = Number(widthInput.value);
        if (w > 0) payload.width = w;
        runMediaOp('/__nova_api/media/convert', payload, function (asset) { insertResultVideoAfter(nodeId, asset); close(); });
      });
      panel.appendChild(convertBtn);

      backdrop.appendChild(panel);
      document.body.appendChild(backdrop);
      backdrop.addEventListener('click', function (ev) { if (ev.target === backdrop) close(); });
    }

    function insertResultAudioAfter(nodeId, asset) {
      const child = {
        tag: 'audio',
        attributes: { src: asset.path, controls: 'true' },
        styles: { width: '100%' },
        children: []
      };
      const info = findParentAndIndex(activeDoc, nodeId);
      if (info) {
        applyOp({ type: 'insert_child', parentId: info.parent.id, child: child, index: info.index + 1 });
      } else if (activeDoc) {
        applyOp({ type: 'insert_child', parentId: activeDoc.id, child: child });
      }
    }

    // The audio counterpart of the video dialog (F-50): one format, one
    // bitrate and an optional trim, all through the same media engine.
    function openAudioDialog(nodeId, src, duration) {
      if (!src) { showMediaToast('This element has no source path.', true); return; }
      const existing = document.getElementById('__nova_audio_dialog');
      if (existing && existing.parentNode) existing.parentNode.removeChild(existing);

      const backdrop = document.createElement('div');
      backdrop.id = '__nova_audio_dialog';
      backdrop.style.cssText = 'position:fixed;top:0;left:0;right:0;bottom:0;z-index:1000002;background:rgba(2,6,23,0.6);display:flex;align-items:center;justify-content:center;font-family:-apple-system,BlinkMacSystemFont,Segoe UI,sans-serif;';

      const panel = document.createElement('div');
      panel.style.cssText = 'width:400px;max-width:92vw;background:#1e293b;border:1px solid #334155;border-radius:12px;padding:20px;box-shadow:0 20px 60px rgba(0,0,0,0.6);color:#e2e8f0;';

      const close = function () {
        if (backdrop.parentNode) backdrop.parentNode.removeChild(backdrop);
      };

      const heading = document.createElement('h3');
      heading.textContent = 'Audio: Convert / Trim';
      heading.style.cssText = 'margin:0 0 12px;font-size:15px;font-weight:600;';
      panel.appendChild(heading);

      const preview = document.createElement('audio');
      preview.src = previewUrlForSrc(src);
      preview.controls = true;
      preview.style.cssText = 'width:100%;margin-bottom:6px;';
      panel.appendChild(preview);

      const presetSelect = document.createElement('select');
      presetSelect.style.cssText = 'background:#0f172a;border:1px solid #334155;border-radius:6px;color:#e2e8f0;padding:4px 8px;font-size:13px;';
      ['mp3', 'ogg', 'm4a'].forEach(function (p) {
        const opt = document.createElement('option');
        opt.value = p;
        opt.textContent = p;
        presetSelect.appendChild(opt);
      });
      panel.appendChild(mediaDialogField('Output format', presetSelect));

      const bitrateSelect = document.createElement('select');
      bitrateSelect.style.cssText = presetSelect.style.cssText;
      ['96k', '128k', '192k', '320k'].forEach(function (b) {
        const opt = document.createElement('option');
        opt.value = b;
        opt.textContent = b;
        if (b === '128k') opt.selected = true;
        bitrateSelect.appendChild(opt);
      });
      panel.appendChild(mediaDialogField('Bitrate', bitrateSelect));

      panel.appendChild(mediaSectionTitle('Trim'));
      const startInput = mediaNumberInput(0, 0, duration || undefined, 0.1);
      const durationInput = mediaNumberInput(duration ? Number(duration.toFixed(2)) : 5, 0.1, undefined, 0.1);
      panel.appendChild(mediaDialogField('Start (s)', startInput));
      panel.appendChild(mediaDialogField('Duration (s)', durationInput));

      const convertBtn = mediaDialogButton('Convert & insert');
      convertBtn.addEventListener('click', function () {
        runMediaOp('/__nova_api/media/audio-convert', {
          sourcePath: src,
          preset: presetSelect.value,
          bitrate: bitrateSelect.value,
          startSec: Number(startInput.value),
          durationSec: Number(durationInput.value)
        }, function (asset) { insertResultAudioAfter(nodeId, asset); close(); });
      });
      panel.appendChild(convertBtn);

      backdrop.appendChild(panel);
      document.body.appendChild(backdrop);
      backdrop.addEventListener('click', function (ev) { if (ev.target === backdrop) close(); });
    }

    // ---- The design panel: the fonts, the palette and the gradient ----

    function closeDesignPanel() {
      const el = document.getElementById('__nova_design_panel');
      if (el && el.parentNode) el.parentNode.removeChild(el);
    }

    function designRow(labelText, control) {
      const row = document.createElement('div');
      row.style.cssText = 'display:flex;align-items:center;gap:8px;padding:5px 0;';
      const key = document.createElement('label');
      key.textContent = labelText;
      key.style.cssText = 'flex:1;font-size:12px;color:#94a3b8;';
      row.appendChild(key);
      row.appendChild(control);
      return row;
    }

    function designColorInput(value, onChange) {
      const wrap = document.createElement('div');
      wrap.style.cssText = 'display:flex;align-items:center;gap:6px;';
      const picker = document.createElement('input');
      picker.type = 'color';
      picker.value = /^#[0-9a-f]{6}$/i.test(String(value || '')) ? value : '#38bdf8';
      picker.style.cssText = 'width:34px;height:26px;border:1px solid #334155;border-radius:6px;background:transparent;padding:0;cursor:pointer;';
      const text = document.createElement('input');
      text.type = 'text';
      text.value = String(value || '');
      text.style.cssText = 'width:82px;background:#0f172a;border:1px solid #334155;border-radius:6px;color:#e2e8f0;padding:4px 6px;font-size:12px;';
      picker.addEventListener('input', function () { text.value = picker.value; onChange(picker.value); });
      text.addEventListener('change', function () { onChange(text.value); });
      wrap.appendChild(picker);
      wrap.appendChild(text);
      return wrap;
    }

    /**
     * A preview of a font, in that font. The Studio's own document needs the
     * @font-face for it - the font file is served by the same origin as the
     * project, so the preview needs no download of its own.
     */
    function fontPreviewStyle() {
      if (document.getElementById('__nova_font_preview_faces')) return;
      const style = document.createElement('style');
      style.id = '__nova_font_preview_faces';
      document.head.appendChild(style);
    }

    function ensureFontFace(family, source) {
      fontPreviewStyle();
      const style = document.getElementById('__nova_font_preview_faces');
      const rule = '@font-face { font-family: "' + family + '"; src: url("/' + source + '") format("woff2"); font-display: swap; }';
      if (style.textContent.indexOf(rule) >= 0) return;
      style.textContent = style.textContent + '\\n' + rule;
    }

    function fontPreview(family, source, sample) {
      if (source) ensureFontFace(family, source);
      const box = document.createElement('div');
      box.style.cssText = 'background:#0f172a;border:1px solid #334155;border-radius:8px;padding:8px 10px;margin-bottom:6px;';
      const name = document.createElement('div');
      name.textContent = family;
      name.style.cssText = 'font-size:10px;color:#94a3b8;text-transform:uppercase;letter-spacing:0.05em;';
      const text = document.createElement('div');
      text.textContent = sample || 'The quick brown fox jumps over the lazy dog';
      text.style.cssText = 'font-size:15px;color:#e2e8f0;margin-top:4px;line-height:1.3;' +
        (family ? 'font-family: "' + family + '", sans-serif;' : '');
      box.appendChild(name);
      box.appendChild(text);
      return box;
    }

    async function openDesignPanel() {
      closeDesignPanel();
      const panel = document.createElement('div');
      panel.id = '__nova_design_panel';
      panel.style.cssText = 'position:fixed;top:64px;right:16px;z-index:1000001;width:380px;max-height:80vh;display:flex;flex-direction:column;background:#1e293b;border:1px solid #334155;border-radius:12px;box-shadow:0 20px 60px rgba(0,0,0,0.6);color:#e2e8f0;font-family:-apple-system,BlinkMacSystemFont,Segoe UI,sans-serif;overflow:hidden;';

      const header = document.createElement('div');
      header.style.cssText = 'display:flex;align-items:center;justify-content:space-between;padding:12px 14px;border-bottom:1px solid #334155;';
      const h = document.createElement('span');
      h.textContent = 'Design';
      h.style.cssText = 'font-size:14px;font-weight:600;';
      const closeBtn = document.createElement('button');
      closeBtn.type = 'button';
      closeBtn.textContent = '\u00d7';
      closeBtn.style.cssText = 'background:transparent;border:none;color:#94a3b8;font-size:18px;cursor:pointer;line-height:1;';
      closeBtn.addEventListener('click', closeDesignPanel);
      header.appendChild(h);
      header.appendChild(closeBtn);
      panel.appendChild(header);

      const body = document.createElement('div');
      body.style.cssText = 'overflow:auto;padding:10px 14px;flex:1;';
      panel.appendChild(body);

      const footer = document.createElement('div');
      footer.style.cssText = 'display:flex;gap:8px;padding:10px 12px;border-top:1px solid #334155;';
      const saveBtn = document.createElement('button');
      saveBtn.type = 'button';
      saveBtn.textContent = 'Save to project';
      saveBtn.style.cssText = 'flex:1;background:#2563eb;border:none;color:#fff;border-radius:6px;padding:8px;font-size:13px;font-weight:600;cursor:pointer;';
      footer.appendChild(saveBtn);
      panel.appendChild(footer);

      document.body.appendChild(panel);

      const installed = currentFonts || [];
      const installedFamilies = installed.map(function (font) { return String(font.family); });

      // ---- 1. Fonts: the ones the project has, with a preview ----
      body.appendChild(designSectionTitle('Fonts'));
      const fontsBox = document.createElement('div');
      body.appendChild(fontsBox);

      // ---- 2. Downloading: the catalog ----
      body.appendChild(designSectionTitle('Downloading'));
      const search = document.createElement('input');
      search.type = 'text';
      search.placeholder = 'Search the catalog...';
      search.style.cssText = 'width:100%;background:#0f172a;border:1px solid #334155;border-radius:6px;color:#e2e8f0;padding:5px 8px;font-size:12px;margin-bottom:6px;';
      body.appendChild(search);
      const downloadingBox = document.createElement('div');
      body.appendChild(downloadingBox);

      // ---- 3. Downloads: what is already in the project ----
      body.appendChild(designSectionTitle('Downloads'));
      const downloadsBox = document.createElement('div');
      body.appendChild(downloadsBox);

      // ---- The palette ----
      body.appendChild(designSectionTitle('Palette'));
      const tokens = Object.assign({}, currentThemeTokens || {});
      const palette = ['primaryColor', 'secondaryColor', 'accentColor', 'backgroundColor', 'textColor'];
      palette.forEach(function (key) {
        body.appendChild(designRow(key.replace('Color', ''), designColorInput(tokens[key] || '#38bdf8', function (value) {
          tokens[key] = value;
        })));
      });
      const radiusInput = document.createElement('input');
      radiusInput.type = 'text';
      radiusInput.value = String(tokens.borderRadius || '12px');
      radiusInput.style.cssText = 'width:82px;background:#0f172a;border:1px solid #334155;border-radius:6px;color:#e2e8f0;padding:4px 6px;font-size:12px;';
      radiusInput.addEventListener('change', function () { tokens.borderRadius = radiusInput.value; });
      body.appendChild(designRow('Radius', radiusInput));

      // ---- The gradient ----
      body.appendChild(designSectionTitle('Gradient'));
      const gradient = Object.assign({ type: 'linear', angle: 90, colors: ['#38bdf8', '#818cf8'] }, (tokens.gradient || {}));
      const stopsBox = document.createElement('div');
      stopsBox.style.cssText = 'display:flex;flex-direction:column;gap:6px;margin-bottom:8px;';
      body.appendChild(stopsBox);

      // The gradient's own preview.
      const gradientPreview = document.createElement('div');
      gradientPreview.style.cssText = 'height:44px;border-radius:8px;border:1px solid #334155;margin-bottom:8px;';
      body.appendChild(gradientPreview);

      function gradientValue() {
        const stops = gradient.colors.map(function (c) { return String(c).trim(); }).filter(function (c) { return c.length > 0; });
        if (stops.length < 2) return 'none';
        return gradient.type === 'radial'
          ? 'radial-gradient(circle at 50% 0%, ' + stops.join(', ') + ')'
          : 'linear-gradient(' + (Number(gradient.angle) || 0) + 'deg, ' + stops.join(', ') + ')';
      }
      function renderGradientPreview() {
        gradientPreview.style.backgroundImage = gradientValue();
      }
      renderGradientPreview();

      const gradientKind = document.createElement('select');
      gradientKind.style.cssText = 'width:100%;background:#0f172a;border:1px solid #334155;border-radius:6px;color:#e2e8f0;padding:4px 8px;font-size:12px;';
      ['linear', 'radial'].forEach(function (kind) {
        const opt = document.createElement('option');
        opt.value = kind;
        opt.textContent = kind;
        gradientKind.appendChild(opt);
      });
      gradientKind.value = gradient.type;
      gradientKind.addEventListener('change', function () { gradient.type = gradientKind.value; renderGradientPreview(); });
      body.appendChild(designRow('Type', gradientKind));

      const angleInput = document.createElement('input');
      angleInput.type = 'number';
      angleInput.min = '0';
      angleInput.max = '360';
      angleInput.value = String(gradient.angle);
      angleInput.style.cssText = 'width:82px;background:#0f172a;border:1px solid #334155;border-radius:6px;color:#e2e8f0;padding:4px 6px;font-size:12px;';
      angleInput.addEventListener('change', function () { gradient.angle = Number(angleInput.value) || 0; renderGradientPreview(); });
      body.appendChild(designRow('Angle', angleInput));

      function renderStops() {
        stopsBox.innerHTML = '';
        gradient.colors.forEach(function (color, index) {
          const row = document.createElement('div');
          row.style.cssText = 'display:flex;align-items:center;gap:6px;';
          const picker = designColorInput(color, function (value) { gradient.colors[index] = value; renderGradientPreview(); });
          picker.style.flex = '1';
          const remove = document.createElement('button');
          remove.type = 'button';
          remove.textContent = '\u00d7';
          remove.style.cssText = 'background:transparent;border:none;color:#94a3b8;font-size:16px;cursor:pointer;';
          remove.addEventListener('click', function () {
            if (gradient.colors.length <= 2) { showMediaToast('A gradient needs at least two colours.', true); return; }
            gradient.colors.splice(index, 1);
            renderStops();
            renderGradientPreview();
          });
          row.appendChild(picker);
          row.appendChild(remove);
          stopsBox.appendChild(row);
        });
        const add = document.createElement('button');
        add.type = 'button';
        add.textContent = '+ Add a stop';
        add.style.cssText = 'align-self:flex-start;background:transparent;border:1px dashed #475569;color:#94a3b8;border-radius:6px;padding:4px 8px;font-size:12px;cursor:pointer;';
        add.addEventListener('click', function () {
          gradient.colors.push('#ec4899');
          renderStops();
          renderGradientPreview();
        });
        stopsBox.appendChild(add);
      }
      renderStops();

      const applyGradient = document.createElement('button');
      applyGradient.type = 'button';
      applyGradient.textContent = 'Apply the gradient to the selected element';
      applyGradient.style.cssText = 'width:100%;background:transparent;border:1px solid #334155;color:#e2e8f0;border-radius:6px;padding:7px;font-size:12px;cursor:pointer;margin-top:4px;';
      applyGradient.addEventListener('click', function () {
        if (!selectedId) { showMediaToast('Select an element first.', true); return; }
        const value = gradientValue();
        if (value === 'none') { showMediaToast('A gradient needs at least two colours.', true); return; }
        applyOp({ type: 'set_style', targetId: selectedId, property: 'background-image', value: value });
        applyOp({ type: 'set_style', targetId: selectedId, property: 'background-size', value: 'cover' });
        showMediaToast('The gradient is on the selected element.');
      });
      body.appendChild(applyGradient);

      // ---- The font catalog ----
      let families = [];
      try {
        const res = await fetch('/__nova_api/fonts');
        const data = await res.json();
        families = (data && data.families) || [];
      } catch (err) {
        families = [];
      }

      function renderFonts() {
        fontsBox.innerHTML = '';
        if (!installed.length) {
          const empty = document.createElement('div');
          empty.textContent = 'No font is in this project yet. Download one below.';
          empty.style.cssText = 'font-size:12px;color:#94a3b8;';
          fontsBox.appendChild(empty);
          return;
        }
        installed.forEach(function (font) {
          const box = fontPreview(font.family, font.source);
          const use = document.createElement('button');
          use.type = 'button';
          use.textContent = installedFamilies[0] === font.family ? 'The page uses this font' : 'Use for the page';
          use.style.cssText = 'width:100%;background:transparent;border:1px solid #334155;color:#e2e8f0;border-radius:6px;padding:5px;font-size:11px;cursor:pointer;margin-bottom:10px;' +
            (installedFamilies[0] === font.family ? 'opacity:0.5;cursor:default;' : '');
          if (installedFamilies[0] !== font.family) {
            use.addEventListener('click', function () {
              chosenFont = font;
              renderFonts();
              saveBtn.textContent = 'Save the font';
            });
          }
          box.appendChild(use);
          fontsBox.appendChild(box);
        });
      }

      function renderDownloads() {
        downloadsBox.innerHTML = '';
        if (!installed.length) {
          const empty = document.createElement('div');
          empty.textContent = 'Nothing downloaded yet.';
          empty.style.cssText = 'font-size:12px;color:#94a3b8;';
          downloadsBox.appendChild(empty);
          return;
        }
        installed.forEach(function (font) {
          const row = document.createElement('div');
          row.style.cssText = 'display:flex;align-items:center;gap:8px;padding:5px 0;border-bottom:1px solid #1e293b;font-size:12px;';
          const name = document.createElement('span');
          name.textContent = font.family;
          name.style.cssText = 'flex:1;color:#e2e8f0;';
          const source = document.createElement('span');
          source.textContent = font.source || '';
          source.style.cssText = 'color:#64748b;font-size:10px;';
          row.appendChild(name);
          row.appendChild(source);
          downloadsBox.appendChild(row);
        });
      }

      function renderDownloading() {
        downloadingBox.innerHTML = '';
        const wanted = String(search.value || '').trim().toLowerCase();
        const list = families.filter(function (font) {
          if (!wanted) return true;
          return String(font.family).toLowerCase().indexOf(wanted) >= 0;
        }).slice(0, 40);
        if (!list.length) {
          const empty = document.createElement('div');
          empty.textContent = 'No family matches that search.';
          empty.style.cssText = 'font-size:12px;color:#94a3b8;';
          downloadingBox.appendChild(empty);
          return;
        }
        list.forEach(function (font) {
          const row = document.createElement('div');
          row.style.cssText = 'display:flex;align-items:center;gap:8px;padding:4px 0;font-size:12px;';
          const name = document.createElement('span');
          name.textContent = font.family;
          name.style.cssText = 'flex:1;color:#e2e8f0;';
          const category = document.createElement('span');
          category.textContent = font.category;
          category.style.cssText = 'color:#64748b;font-size:10px;';
          const button = document.createElement('button');
          button.type = 'button';
          button.textContent = font.installed ? 'Downloaded' : 'Download';
          button.style.cssText = 'background:' + (font.installed ? 'transparent' : '#2563eb') + ';border:1px solid #334155;color:' + (font.installed ? '#64748b' : '#fff') + ';border-radius:6px;padding:3px 8px;font-size:11px;cursor:' + (font.installed ? 'default' : 'pointer') + ';';
          if (!font.installed) {
            button.addEventListener('click', function () {
              button.textContent = 'Downloading...';
              button.disabled = true;
              fetch('/__nova_api/fonts/add', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ family: font.family })
              })
                .then(function (res) { return res.json(); })
                .then(function (data) {
                  if (!data || !data.success) {
                    button.textContent = 'Download';
                    button.disabled = false;
                    showMediaToast('Could not download: ' + ((data && data.error) || 'unknown error'), true);
                    return;
                  }
                  currentFonts = data.fonts || [];
                  showMediaToast('Downloaded ' + data.family + ' (' + Math.round((data.bytes || 0) / 1024) + ' kB).');
                  openDesignPanel();
                })
                .catch(function (err) {
                  button.textContent = 'Download';
                  button.disabled = false;
                  showMediaToast('Could not download: ' + (err && err.message ? err.message : String(err)), true);
                });
            });
          }
          row.appendChild(name);
          row.appendChild(category);
          row.appendChild(button);
          downloadingBox.appendChild(row);
        });
      }

      search.addEventListener('input', renderDownloading);
      renderFonts();
      renderDownloads();
      renderDownloading();

      // ---- Saving ----
      let chosenFont = installed.length > 0 ? installed[0] : null;
      saveBtn.addEventListener('click', async function () {
        saveBtn.textContent = 'Saving...';
        tokens.gradient = { type: gradient.type, angle: Number(gradient.angle) || 0, colors: gradient.colors.slice() };
        const fonts = chosenFont ? [chosenFont] : installed;
        try {
          const res = await fetch('/__nova_api/theme', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              theme: currentTheme,
              themePreset: currentThemePreset,
              themeTokens: tokens,
              fonts: fonts
            })
          });
        const data = await res.json();
        if (data.success) {
            currentThemeTokens = data.themeTokens || tokens;
            if (Array.isArray(data.fonts)) currentFonts = data.fonts;
            saveBtn.textContent = 'Saved';
            reloadPreview();
            setTimeout(function () { saveBtn.textContent = 'Save to project'; }, 1200);
          } else {
            saveBtn.textContent = 'Save to project';
            showMediaToast('Could not save: ' + ((data && data.error) || 'unknown error'), true);
          }
        } catch (err) {
          saveBtn.textContent = 'Save to project';
          showMediaToast('Could not save: ' + (err && err.message ? err.message : String(err)), true);
        }
      });
    }

    function designSectionTitle(text) {
      const title = document.createElement('div');
      title.textContent = text;
      title.style.cssText = 'font-size:11px;text-transform:uppercase;letter-spacing:0.05em;color:#94a3b8;margin:12px 0 6px;padding-top:8px;border-top:1px solid #334155;';
      return title;
    }

    // ---- Project assets panel (AST-01) ----

    function assetKindIcon(kind) {
      if (kind === 'image') return 'IMG';
      if (kind === 'video') return 'VID';
      if (kind === 'audio') return 'AUD';
      if (kind === 'font') return 'FNT';
      return '···';
    }

    function closeAssetsPanel() {
      const el = document.getElementById('__nova_assets_panel');
      if (el && el.parentNode) el.parentNode.removeChild(el);
    }

    function assetInsertNode(asset) {
      if (!activeDoc) return;
      const tag = asset.kind === 'video' ? 'video' : asset.kind === 'audio' ? 'audio' : 'image';
      const attributes = { src: asset.path };
      if (tag === 'video' || tag === 'audio') attributes.controls = 'true';
      else attributes.alt = '';
      const child = { tag: tag, attributes: attributes, styles: { width: '100%' }, children: [] };
      const parentId = selectedId && findNode(activeDoc, selectedId) ? selectedId : activeDoc.id;
      applyOp({ type: 'insert_child', parentId: parentId, child: child });
    }

    async function assetDelete(assetPath, force) {
      try {
        const res = await fetch('/__nova_api/assets/remove', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ path: assetPath, force: force === true })
        });
        const data = await res.json();
        if (!data || !data.success) {
          if (res.status === 409) {
            const refs = (data && data.referencedBy) || [];
            if (window.confirm('This asset is referenced by: ' + refs.join(', ') + '. Delete anyway?')) {
              return assetDelete(assetPath, true);
            }
            return false;
          }
          showMediaToast('Delete failed: ' + ((data && data.error) || res.status), true);
          return false;
        }
        showMediaToast('Removed ' + assetPath);
        return true;
      } catch (err) {
        showMediaToast('Delete failed: ' + (err && err.message ? err.message : String(err)), true);
        return false;
      }
    }

    function readFileAsBase64(file) {
      return new Promise(function (resolve, reject) {
        const reader = new FileReader();
        reader.onload = function () {
          const result = String(reader.result || '');
          const comma = result.indexOf(',');
          resolve(comma >= 0 ? result.slice(comma + 1) : '');
        };
        reader.onerror = function () { reject(reader.error || new Error('read failed')); };
        reader.readAsDataURL(file);
      });
    }

    async function importAssetFile(file, onDone) {
      try {
        const dataBase64 = await readFileAsBase64(file);
        const res = await fetch('/__nova_api/assets/import', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: file.name, dataBase64: dataBase64 })
        });
        const data = await res.json();
        if (!data || !data.success) {
          showMediaToast('Import failed: ' + ((data && data.error) || res.status), true);
          return;
        }
        showMediaToast((data.created ? 'Imported ' : 'Reused ') + data.asset.path);
      } catch (err) {
        showMediaToast('Import failed: ' + (err && err.message ? err.message : String(err)), true);
      } finally {
        if (onDone) onDone();
      }
    }

    function assetRow(asset, isUnused, isDup, onChanged) {
      const row = document.createElement('div');
      row.style.cssText = 'display:flex;align-items:center;gap:8px;padding:6px 8px;border-radius:6px;';
      row.addEventListener('mouseenter', function () { row.style.background = '#0f172a'; });
      row.addEventListener('mouseleave', function () { row.style.background = 'transparent'; });

      const badge = document.createElement('span');
      badge.textContent = assetKindIcon(asset.kind);
      badge.style.cssText = 'flex:none;width:34px;text-align:center;font-size:10px;font-weight:700;letter-spacing:0.05em;color:#93c5fd;background:#1e3a8a;border-radius:4px;padding:3px 0;';

      const info = document.createElement('div');
      info.style.cssText = 'flex:1;min-width:0;';
      const name = document.createElement('div');
      name.textContent = asset.path;
      name.title = asset.path;
      name.style.cssText = 'font-size:12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;';
      info.appendChild(name);
      const sub = document.createElement('div');
      const tags = [Math.max(1, Math.round(asset.size / 1024)) + ' KB'];
      if (isUnused) tags.push('unused');
      if (isDup) tags.push('duplicate');
      sub.textContent = tags.join(' · ');
      sub.style.cssText = 'font-size:10px;color:' + (isUnused ? '#f59e0b' : '#64748b') + ';';
      info.appendChild(sub);

      const insertBtn = document.createElement('button');
      insertBtn.type = 'button';
      insertBtn.textContent = 'Insert';
      insertBtn.title = 'Insert as element at the current selection';
      insertBtn.style.cssText = 'flex:none;padding:4px 8px;background:#334155;border:none;border-radius:5px;color:#e2e8f0;font-size:11px;cursor:pointer;';
      insertBtn.addEventListener('click', function () { assetInsertNode(asset); });

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.textContent = '\u00d7';
      delBtn.title = 'Delete asset';
      delBtn.style.cssText = 'flex:none;width:22px;height:22px;background:transparent;border:none;color:#f87171;font-size:15px;cursor:pointer;';
      delBtn.addEventListener('click', async function () {
        const ok = await assetDelete(asset.path, false);
        if (ok && onChanged) onChanged();
      });

      row.appendChild(badge);
      row.appendChild(info);
      row.appendChild(insertBtn);
      row.appendChild(delBtn);
      return row;
    }

    async function refreshAssetsPanel(listEl, metaEl) {
      try {
        const res = await fetch('/__nova_api/assets');
        const data = await res.json();
        if (!data || !data.success) {
          listEl.textContent = 'Failed to load assets.';
          return;
        }
        const unused = {};
        const dup = {};
        (data.unused || []).forEach(function (p) { unused[p] = true; });
        (data.duplicates || []).forEach(function (group) { group.forEach(function (p) { dup[p] = true; }); });
        metaEl.textContent = data.count + ' asset(s), ' + ((data.unused && data.unused.length) || 0) + ' unused';
        listEl.innerHTML = '';
        if (!data.assets || data.assets.length === 0) {
          const empty = document.createElement('div');
          empty.textContent = 'No assets yet. Drag files here or click Import.';
          empty.style.cssText = 'color:#64748b;font-size:12px;padding:10px 4px;';
          listEl.appendChild(empty);
          return;
        }
        data.assets.forEach(function (asset) {
          listEl.appendChild(assetRow(asset, unused[asset.path], dup[asset.path], function () { refreshAssetsPanel(listEl, metaEl); }));
        });
      } catch (err) {
        listEl.textContent = 'Failed to load assets: ' + (err && err.message ? err.message : String(err));
      }
    }

    function openAssetsPanel() {
      closeAssetsPanel();
      const panel = document.createElement('div');
      panel.id = '__nova_assets_panel';
      panel.style.cssText = 'position:fixed;top:64px;right:16px;z-index:1000001;width:340px;max-height:75vh;display:flex;flex-direction:column;background:#1e293b;border:1px solid #334155;border-radius:12px;box-shadow:0 20px 60px rgba(0,0,0,0.6);color:#e2e8f0;font-family:-apple-system,BlinkMacSystemFont,Segoe UI,sans-serif;overflow:hidden;';

      const header = document.createElement('div');
      header.style.cssText = 'display:flex;align-items:center;justify-content:space-between;padding:12px 14px;border-bottom:1px solid #334155;';
      const h = document.createElement('span');
      h.textContent = 'Project Assets';
      h.style.cssText = 'font-size:14px;font-weight:600;';
      const closeBtn = document.createElement('button');
      closeBtn.type = 'button';
      closeBtn.textContent = '\u00d7';
      closeBtn.style.cssText = 'background:transparent;border:none;color:#94a3b8;font-size:18px;cursor:pointer;line-height:1;';
      closeBtn.addEventListener('click', closeAssetsPanel);
      header.appendChild(h);
      header.appendChild(closeBtn);
      panel.appendChild(header);

      const meta = document.createElement('div');
      meta.style.cssText = 'padding:8px 14px;font-size:12px;color:#94a3b8;border-bottom:1px solid #334155;';
      meta.textContent = 'Loading...';
      panel.appendChild(meta);

      const list = document.createElement('div');
      list.style.cssText = 'overflow:auto;padding:6px 8px;flex:1;';
      panel.appendChild(list);

      const footer = document.createElement('div');
      footer.style.cssText = 'display:flex;gap:8px;padding:10px 12px;border-top:1px solid #334155;';
      const importInput = document.createElement('input');
      importInput.type = 'file';
      importInput.multiple = true;
      importInput.style.display = 'none';
      importInput.addEventListener('change', function () {
        const files = importInput.files ? Array.prototype.slice.call(importInput.files) : [];
        files.forEach(function (f) { importAssetFile(f, function () { refreshAssetsPanel(list, meta); }); });
        importInput.value = '';
      });
      const importBtn = document.createElement('button');
      importBtn.type = 'button';
      importBtn.textContent = 'Import files...';
      importBtn.style.cssText = 'flex:1;padding:7px;background:#2563eb;border:none;border-radius:6px;color:#fff;font-size:13px;font-weight:600;cursor:pointer;';
      importBtn.addEventListener('click', function () { importInput.click(); });
      const refreshBtn = document.createElement('button');
      refreshBtn.type = 'button';
      refreshBtn.textContent = 'Refresh';
      refreshBtn.style.cssText = 'padding:7px 12px;background:#334155;border:none;border-radius:6px;color:#e2e8f0;font-size:13px;cursor:pointer;';
      refreshBtn.addEventListener('click', function () { refreshAssetsPanel(list, meta); });
      footer.appendChild(importInput);
      footer.appendChild(importBtn);
      footer.appendChild(refreshBtn);
      panel.appendChild(footer);

      panel.addEventListener('dragover', function (ev) { ev.preventDefault(); panel.style.borderColor = '#2563eb'; });
      panel.addEventListener('dragleave', function () { panel.style.borderColor = '#334155'; });
      panel.addEventListener('drop', function (ev) {
        ev.preventDefault();
        panel.style.borderColor = '#334155';
        const files = ev.dataTransfer && ev.dataTransfer.files ? Array.prototype.slice.call(ev.dataTransfer.files) : [];
        files.forEach(function (f) { importAssetFile(f, function () { refreshAssetsPanel(list, meta); }); });
      });

      document.body.appendChild(panel);

      // SSE listener for live asset updates (AST-01 watch mode)
      if (!window.__novaAssetsEventSource) {
        const es = new EventSource('/__nova_api/assets/watch' + (window.__NOVA_CAPABILITY__ ? '?capability=' + encodeURIComponent(window.__NOVA_CAPABILITY__) : ''));
        es.onmessage = function (ev) {
          try {
            const msg = JSON.parse(ev.data);
            if (msg && msg.type === 'change') {
              refreshAssetsPanel(list, meta);
            }
          } catch {}
        };
        es.onerror = function () { es.close(); };
        window.__novaAssetsEventSource = es;
      }

      refreshAssetsPanel(list, meta);
    }

    document.addEventListener('pointerdown', function (ev) {
      if (mediaMenuEl && !mediaMenuEl.contains(ev.target)) hideMediaMenu();
    }, true);
    window.addEventListener('resize', hideMediaMenu);
    document.addEventListener('keydown', function (ev) { if (ev.key === 'Escape') hideMediaMenu(); });

    async function triggerUndo() {
      if (!canUndo) return;
      try {
        const res = await fetch('/__nova_api/undo', { method: 'POST' });
        const data = await res.json();
        if (data.success) {
          activeDoc = data.document;
          canUndo = data.canUndo;
          canRedo = data.canRedo;
          updateToolbar();
          updateMemoryBadge(data.memory);
          renderTree();
          renderInspector();
          if (!isEditorDirty && (currentViewMode === 'split' || currentViewMode === 'code')) {
            loadEditorSource();
          }
        }
      } catch {}
    }

    async function triggerRedo() {
      if (!canRedo) return;
      try {
        const res = await fetch('/__nova_api/redo', { method: 'POST' });
        const data = await res.json();
        if (data.success) {
          activeDoc = data.document;
          canUndo = data.canUndo;
          canRedo = data.canRedo;
          updateToolbar();
          updateMemoryBadge(data.memory);
          renderTree();
          renderInspector();
          if (!isEditorDirty && (currentViewMode === 'split' || currentViewMode === 'code')) {
            loadEditorSource();
          }
        }
      } catch {}
    }

    const DEVICE_SPECS = {
      'responsive': { name: 'Responsive (100%)', width: 0, height: 0, type: 'responsive' },
      'desktop-1440': { name: 'Desktop', width: 1440, height: 900, type: 'desktop' },
      'ipad-pro': { name: 'iPad Pro', width: 1024, height: 1366, type: 'tablet' },
      'ipad-air': { name: 'iPad Air', width: 768, height: 1024, type: 'tablet' },
      'iphone-16-pro': { name: 'iPhone 16 Pro', width: 393, height: 852, type: 'mobile' },
      'iphone-se': { name: 'iPhone SE', width: 375, height: 667, type: 'mobile' },
      'pixel-8': { name: 'Pixel 8', width: 412, height: 915, type: 'mobile' },
      'custom': { name: 'Custom', width: 800, height: 600, type: 'desktop' }
    };

    const BREAKPOINTS = [
      { id: '2xl', label: '2XL', min: 1536, defaultW: 1536 },
      { id: 'xl',  label: 'XL',  min: 1280, defaultW: 1280 },
      { id: 'lg',  label: 'LG',  min: 1024, defaultW: 1024 },
      { id: 'md',  label: 'MD',  min: 768,  defaultW: 768 },
      { id: 'sm',  label: 'SM',  min: 640,  defaultW: 640 },
      { id: 'xs',  label: 'XS',  min: 0,    defaultW: 480 }
    ];

    let currentDevicePreset = 'responsive';
    let activeEditBreakpoint = 'base';
    let currentTargetWidth = 0;
    let currentTargetHeight = 0;
    let isLandscape = false;
    let isDeviceFrameActive = true;
    let currentZoomMode = 'fit';

    function getBreakpointForWidth(w) {
      if (w >= 1536) return '2xl';
      if (w >= 1280) return 'xl';
      if (w >= 1024) return 'lg';
      if (w >= 768) return 'md';
      if (w >= 640) return 'sm';
      return 'xs';
    }

    function setDevicePreset(presetKey) {
      currentDevicePreset = presetKey;
      const select = document.getElementById('device-preset-select');
      if (select) select.value = presetKey;

      if (presetKey === 'responsive') {
        currentTargetWidth = 0;
        currentTargetHeight = 0;
        isLandscape = false;
        activeEditBreakpoint = 'base';
      } else if (presetKey === 'custom') {
        const dimW = parseInt(document.getElementById('dim-w')?.value) || 800;
        const dimH = parseInt(document.getElementById('dim-h')?.value) || 600;
        currentTargetWidth = dimW;
        currentTargetHeight = dimH;
        isLandscape = currentTargetWidth > currentTargetHeight;
      } else {
        const spec = DEVICE_SPECS[presetKey];
        if (spec) {
          if (spec.type === 'mobile' || spec.type === 'tablet') {
            const portW = Math.min(spec.width, spec.height);
            const portH = Math.max(spec.width, spec.height);
            currentTargetWidth = isLandscape ? portH : portW;
            currentTargetHeight = isLandscape ? portW : portH;
          } else {
            currentTargetWidth = spec.width;
            currentTargetHeight = spec.height;
            isLandscape = true;
          }
        }
      }
      updateCanvasSimulator();
    }

    function setBreakpoint(bpId) {
      const bp = BREAKPOINTS.find(b => b.id === bpId);
      if (!bp) return;
      activeEditBreakpoint = bpId;
      currentDevicePreset = 'custom';
      currentTargetWidth = bp.defaultW;
      if (currentTargetHeight <= 0) {
        const wrap = document.getElementById('canvas-wrapper');
        currentTargetHeight = wrap ? Math.max(600, wrap.clientHeight - 48) : 800;
      }
      isLandscape = currentTargetWidth > currentTargetHeight;
      updateCanvasSimulator();
      if (typeof renderInspector === 'function' && activeInspectorTab === 'properties') renderInspector();
    }

    function setEditBreakpoint(bpId) {
      if (bpId === 'base') {
        activeEditBreakpoint = 'base';
        setDevicePreset('responsive');
      } else {
        setBreakpoint(bpId);
      }
      if (typeof renderInspector === 'function' && activeInspectorTab === 'properties') renderInspector();
    }

    function onCustomDimensionChange() {
      const dimWInput = document.getElementById('dim-w');
      const dimHInput = document.getElementById('dim-h');
      if (!dimWInput || !dimHInput) return;

      let w = parseInt(dimWInput.value) || 800;
      let h = parseInt(dimHInput.value) || 600;
      w = Math.max(200, Math.min(3840, w));
      h = Math.max(200, Math.min(2560, h));

      currentDevicePreset = 'custom';
      currentTargetWidth = w;
      currentTargetHeight = h;
      isLandscape = w > h;
      updateCanvasSimulator();
    }

    function applyOverflowBadge(overX, overY) {
      const badge = document.getElementById('overflow-badge');
      if (!badge) return;
      if (overX || overY) {
        badge.style.display = 'inline-flex';
        badge.textContent = 'Overflow ' + (overX ? 'X' : '') + (overY ? 'Y' : '');
      } else {
        badge.style.display = 'none';
      }
    }

    function detectPreviewOverflow() {
      if (desktopPreview) {
        sendToPreview({ type: 'nova:overflow_query' });
        return;
      }
      const frame = document.getElementById('preview-frame');
      if (!frame) return;
      let overX = false;
      let overY = false;
      try {
        const doc = frame.contentDocument;
        if (doc && doc.documentElement) {
          overX = doc.documentElement.scrollWidth > doc.documentElement.clientWidth + 1;
          overY = doc.documentElement.scrollHeight > doc.documentElement.clientHeight + 1;
        }
      } catch (e) {
        return;
      }
      applyOverflowBadge(overX, overY);
    }

    function onCustomDimensionInput() {
      onCustomDimensionChange();
    }

    function toggleOrientation() {
      if (currentDevicePreset === 'responsive' || currentTargetWidth <= 0) {
        isLandscape = true;
        setDevicePreset('iphone-16-pro');
        return;
      }
      const tmp = currentTargetWidth;
      currentTargetWidth = currentTargetHeight;
      currentTargetHeight = tmp;
      isLandscape = currentTargetWidth > currentTargetHeight;
      updateCanvasSimulator();
    }

    function toggleDeviceFrame() {
      isDeviceFrameActive = !isDeviceFrameActive;
      const btn = document.getElementById('btn-device-frame-toggle');
      if (btn) {
        if (isDeviceFrameActive) btn.classList.add('active');
        else btn.classList.remove('active');
      }
      updateCanvasSimulator();
    }

    function setZoom(zoomVal) {
      currentZoomMode = zoomVal;
      applyCanvasZoom();
    }

    function applyCanvasZoom() {
      const scaler = document.getElementById('canvas-scaler');
      const wrapper = document.getElementById('canvas-wrapper');
      if (!scaler || !wrapper) return;

      if (currentDevicePreset === 'responsive' || currentTargetWidth <= 0) {
        scaler.style.transform = 'none';
        scaler.style.width = '100%';
        scaler.style.height = '100%';
        return;
      }

      scaler.style.width = 'auto';
      scaler.style.height = 'auto';

      let scale = 1;
      if (currentZoomMode === 'fit') {
        const framePad = (isDeviceFrameActive && currentDevicePreset !== 'responsive') ? 36 : 0;
        const totalW = currentTargetWidth + framePad;
        const totalH = currentTargetHeight + framePad;
        const availW = Math.max(120, wrapper.clientWidth - 48);
        const availH = Math.max(120, wrapper.clientHeight - 48);
        scale = Math.min(availW / totalW, availH / totalH, 1);
        if (scale < 0.2) scale = 0.2;
      } else {
        scale = parseFloat(currentZoomMode) || 1;
      }

      scaler.style.transform = 'scale(' + scale.toFixed(3) + ')';
    }

    function updateCanvasSimulator() {
      const presetSelect = document.getElementById('device-preset-select');
      const dimWInput = document.getElementById('dim-w');
      const dimHInput = document.getElementById('dim-h');
      const badge = document.getElementById('viewport-spec-badge');
      const deviceShell = document.getElementById('device-shell');
      const canvasWrapper = document.getElementById('canvas-wrapper');
      const rotateBtn = document.getElementById('btn-orientation-toggle');

      if (!deviceShell || !canvasWrapper) return;

      if (presetSelect) presetSelect.value = currentDevicePreset;

      let effectiveW = currentTargetWidth;
      let effectiveH = currentTargetHeight;

      if (currentDevicePreset === 'responsive' || currentTargetWidth <= 0) {
        effectiveW = Math.max(100, canvasWrapper.clientWidth - 48);
        effectiveH = Math.max(100, canvasWrapper.clientHeight - 48);

        if (dimWInput) dimWInput.value = effectiveW;
        if (dimHInput) dimHInput.value = effectiveH;

        deviceShell.className = 'device-responsive device-frameless';
        deviceShell.style.width = '100%';
        deviceShell.style.height = '100%';
        deviceShell.style.maxWidth = '100%';
        if (rotateBtn) rotateBtn.classList.remove('active');
      } else {
        if (dimWInput) dimWInput.value = currentTargetWidth;
        if (dimHInput) dimHInput.value = currentTargetHeight;

        const spec = DEVICE_SPECS[currentDevicePreset] || { type: 'desktop' };
        const typeClass = 'device-' + (spec.type || 'desktop');
        const landClass = isLandscape ? 'device-landscape' : 'device-portrait';
        const frameClass = (isDeviceFrameActive && currentDevicePreset !== 'responsive') ? 'device-frame-active' : 'device-frameless';

        deviceShell.className = typeClass + ' ' + landClass + ' ' + frameClass;
        deviceShell.style.width = currentTargetWidth + 'px';
        deviceShell.style.height = currentTargetHeight + 'px';
        deviceShell.style.maxWidth = 'none';

        if (rotateBtn) {
          if (isLandscape) rotateBtn.classList.add('active');
          else rotateBtn.classList.remove('active');
        }
      }

      const bp = getBreakpointForWidth(effectiveW);
      document.querySelectorAll('.bp-pill').forEach(pill => {
        if (pill.getAttribute('data-bp') === bp) {
          pill.classList.add('active');
        } else {
          pill.classList.remove('active');
        }
      });

      if (badge) {
        if (currentDevicePreset === 'responsive') {
          badge.textContent = bp.toUpperCase() + ' • ' + effectiveW + ' × ' + effectiveH + ' px (100%)';
        } else {
          badge.textContent = bp.toUpperCase() + ' • ' + currentTargetWidth + ' × ' + currentTargetHeight + ' px';
        }
      }

      applyCanvasZoom();
      setTimeout(() => { if (typeof detectPreviewOverflow === 'function') detectPreviewOverflow(); }, 60);
    }

    function setViewport(mode, btn) {
      if (btn) {
        document.querySelectorAll('.viewport-mode-btn').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
      }
      if (mode === 'desktop') {
        setDevicePreset('responsive');
      } else if (mode === 'tablet') {
        setDevicePreset('ipad-air');
      } else if (mode === 'mobile') {
        setDevicePreset('iphone-se');
      }
    }

    btnUndo.onclick = triggerUndo;
    btnRedo.onclick = triggerRedo;
    btnRefresh.onclick = () => {
      if (desktopPreview) {
        sendToPreview({ type: 'nova:reload' });
        return;
      }
      previewFrame.src = previewFrame.src;
    };

    if (editorTextarea) {
      let highlightRaf = 0;
      const scheduleHighlight = (val) => {
        // Coalesce syntax highlighting to one pass per animation frame instead of per keystroke,
        // which keeps typing responsive on large documents.
        if (highlightRaf) cancelAnimationFrame(highlightRaf);
        highlightRaf = requestAnimationFrame(() => {
          highlightRaf = 0;
          if (editorCodeDisplay) editorCodeDisplay.innerHTML = highlightNovaCode(val) + '\\n';
          updateEditorLineNumbers(val);
        });
      };
      editorTextarea.addEventListener('input', () => {
        const val = editorTextarea.value;
        scheduleHighlight(val);
        setEditorDirty(val !== editorRawSource);
        scheduleEditorLiveAnalysis(val);
      });

      editorTextarea.addEventListener('scroll', () => {
        if (editorCodeDisplay) {
          editorCodeDisplay.scrollTop = editorTextarea.scrollTop;
          editorCodeDisplay.scrollLeft = editorTextarea.scrollLeft;
        }
        if (editorGutter) {
          editorGutter.scrollTop = editorTextarea.scrollTop;
        }
      });

      editorTextarea.addEventListener('keydown', (e) => {
        if (e.key === 'Tab') {
          e.preventDefault();
          const start = editorTextarea.selectionStart;
          const end = editorTextarea.selectionEnd;
          editorTextarea.setRangeText('  ', start, end, 'end');
          const val = editorTextarea.value;
          scheduleHighlight(val);
          setEditorDirty(val !== editorRawSource);
        } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
          e.preventDefault();
          saveEditorSource();
        }
      });
    }

    window.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && (e.key === '\\\\' || e.code === 'Backslash')) {
        e.preventDefault();
        const modes = ['canvas', 'split', 'code'];
        const nextIdx = (modes.indexOf(currentViewMode) + 1) % modes.length;
        setViewMode(modes[nextIdx]);
      } else if ((e.ctrlKey || e.metaKey) && e.key === '1') {
        e.preventDefault();
        setViewMode('code');
      } else if ((e.ctrlKey || e.metaKey) && e.key === '2') {
        e.preventDefault();
        setViewMode('canvas');
      } else if ((e.ctrlKey || e.metaKey) && e.key === '3') {
        e.preventDefault();
        setViewMode('split');
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        if (currentViewMode === 'split' || currentViewMode === 'code') {
          e.preventDefault();
          saveEditorSource();
        }
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
        if (e.shiftKey) {
          e.preventDefault();
          triggerRedo();
        } else {
          e.preventDefault();
          triggerUndo();
        }
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') {
        e.preventDefault();
        triggerRedo();
      }
    });

    window.addEventListener('message', (e) => {
      if (e.origin !== window.location.origin) return;
      // GAP-SEC-04: only the preview frame may drive the Studio. Without the
      // source check, any same-origin page (another tab of the app) could
      // post messages into it.
      if (previewFrame && e.source !== previewFrame.contentWindow) return;
      if (!e.data) return;
      if (e.data.type === 'nova:select') {
        selectNode(e.data.id);
      } else if (e.data.type === 'nova:text_change') {
        // Canvas text editing: the bridge edited an element inline and this is
        // the committed text. It goes back through the normal document
        // operation, so undo, sync and source write-back all apply.
        if (typeof e.data.id === 'string' && e.data.id && typeof e.data.text === 'string') {
          const key = e.data.key === 'label' ? 'label' : 'content';
          // Repatches keep the preview's old node ids after a source rewrite,
          // so the committed id may be stale. Recover by matching the element's
          // original text content back onto the live document.
          if (activeDoc && !findNode(activeDoc, e.data.id)) {
            const original = typeof e.data.original === 'string' ? e.data.original : '';
            let recovered = null;
            const walk = function (node) {
              if (recovered || !node) return;
              if (node.attributes && node.attributes[key] === original) { recovered = node; return; }
              (node.children || []).forEach(function (c) { if (c && typeof c !== 'string') walk(c); });
            };
            walk(activeDoc);
            if (recovered) {
              applyOp({ type: 'set_attribute', targetId: recovered.id, key: key, value: e.data.text.slice(0, 4000) }).catch(function () {});
              return;
            }
          }
          applyOp({ type: 'set_attribute', targetId: e.data.id, key: key, value: e.data.text.slice(0, 4000) }).catch(function () {});
        }
      } else if (e.data.type === 'nova:bridge_ready') {
        if (selectedId) {
          sendToPreview({ type: 'nova:highlight', id: selectedId });
        } else if (e.data.selectedId) {
          selectNode(e.data.selectedId);
        }
        sendToPreview({ type: 'nova:get_state' });
      } else if (e.data.type === 'nova:state_mutation') {
        if (typeof e.data.key === 'string' && e.data.key !== '__proto__' && e.data.key !== 'constructor' && e.data.key !== 'prototype') {
          liveState[e.data.key] = e.data.value;
          if (isTimelineRecording) {
            stateTimeline.push({
              id: 'mut_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
              step: stateTimeline.length,
              key: e.data.key,
              value: e.data.value,
              oldValue: e.data.oldValue,
              action: e.data.action || ('Update ' + e.data.key),
              snapshot: Object.assign({}, e.data.allState || liveState),
              timestamp: e.data.timestamp || Date.now()
            });
            currentTimeTravelIndex = -1;
          }
          if (activeInspectorTab === 'timeline') {
            renderTimelineInspector();
          } else if (activeInspectorTab === 'state') {
            renderStateInspector();
          }
        }
      } else if (e.data.type === 'nova:state_change') {
        if (typeof e.data.key === 'string' && e.data.key !== '__proto__' && e.data.key !== 'constructor' && e.data.key !== 'prototype') {
          liveState[e.data.key] = e.data.value;
          if (activeInspectorTab === 'state') {
            renderStateInspector();
          } else if (activeInspectorTab === 'timeline') {
            renderTimelineInspector();
          }
        }
      } else if (e.data.type === 'nova:state_snapshot') {
        if (e.data.allState && typeof e.data.allState === 'object') {
          for (const k in e.data.allState) {
            if (Object.prototype.hasOwnProperty.call(e.data.allState, k) && k !== '__proto__' && k !== 'constructor' && k !== 'prototype') {
              liveState[k] = e.data.allState[k];
            }
          }
          if (stateTimeline.length === 0) {
            stateTimeline.push({
              id: 'init_' + Date.now(),
              step: 0,
              key: '*',
              value: 'initial',
              oldValue: null,
              action: 'Initial State',
              snapshot: Object.assign({}, liveState),
              timestamp: Date.now()
            });
          }
          if (activeInspectorTab === 'state') {
            renderStateInspector();
          } else if (activeInspectorTab === 'timeline') {
            renderTimelineInspector();
          }
        }
      } else if (e.data.type === 'nova:canvas_drop') {
        if (e.data.drag && e.data.targetId && e.data.position) {
          handleDropAction(e.data.drag, e.data.targetId, e.data.position);
        }
      } else if (e.data.type === 'nova:contextmenu') {
        if (typeof e.data.id === 'string' && e.data.id) {
          selectNode(e.data.id);
          const rect = desktopPreview
            ? { left: 0, top: 0 }
            : previewFrame && previewFrame.getBoundingClientRect
            ? previewFrame.getBoundingClientRect()
            : { left: 0, top: 0 };
          showMediaMenu(e.data.id, rect.left + (Number(e.data.x) || 0), rect.top + (Number(e.data.y) || 0), e.data);
        }
      }
    });

    if (previewFrame) {
      previewFrame.addEventListener('load', () => {
        if (selectedId && !desktopPreview) {
          sendToPreview({ type: 'nova:highlight', id: selectedId });
        }
      });
    }

    try {
      const sse = new EventSource('/__nova_live');
      sse.onmessage = (e) => {
        if (e.data === 'reload') {
          loadProject();
        }
      };
    } catch {}

    function escapeHtml(str) {
      if (!str) return '';
      return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#039;');
    }


    // ---- bottom panel / terminal (VS Code-style) ----
    // The panel markup sits below this script, so its boot takes the
    // DOMContentLoaded turn; the user-facing handlers stay global.
    const panelBoot = function () {
    const panelEl = document.getElementById("nova-bottom-panel");
    const panelResizer = document.getElementById("panel-resizer");
    const panelChevron = document.getElementById("panel-chevron");
    const termOut = document.getElementById("term-out");
    const termIn = document.getElementById("term-in");
    const termPrompt = document.getElementById("term-prompt");
    const termForm = document.getElementById("term-form");
    const termHistory = [];
    let termHistoryIdx = -1;
    let termBusy = false;

    function capHeaders() {
      return window.__NOVA_CAPABILITY__ ? { "x-nova-capability": window.__NOVA_CAPABILITY__ } : {};
    }

    function appendOut(text, cls) {
      if (!termOut) return;
      const line = document.createElement("div");
      if (cls) line.className = cls;
      line.textContent = text;
      termOut.appendChild(line);
      termOut.scrollTop = termOut.scrollHeight;
    }

    function updatePrompt(cwd) {
      if (termPrompt && cwd) termPrompt.textContent = "> " + (cwd.length > 46 ? "\u2026" + cwd.slice(-45) : cwd);
    }

    async function runCommand(cmd) {
      if (!cmd || termBusy) return;
      termBusy = true;
      appendOut("> " + cmd, "terminal-cmd");
      try {
        const res = await fetch("/__nova_api/terminal", {
          method: "POST",
          headers: Object.assign({ "Content-Type": "application/json" }, capHeaders()),
          body: JSON.stringify({ command: cmd })
        });
        const data = await res.json();
        if (data.cwd) updatePrompt(data.cwd);
        if (data.output) {
          if (!data.success) appendOut(data.output, "terminal-warn"); else appendOut(data.output);
        }
        if (!data.success && data.error) appendOut(data.error, "terminal-warn");
      } catch (err) {
        appendOut(String(err && err.message || err), "terminal-warn");
      }
      termBusy = false;
      if (termIn) termIn.focus();
    }

    function clearTerminal() {
      if (termOut) termOut.textContent = "";
    }

    function focusTerminal() {
      if (termIn && !termIn.disabled) termIn.focus();
    }

    // The panel is a fixed bottom overlay; it never reshapes the studio
    // layout (the canvas geometry and the committed visual baseline are
    // viewport-stable), it only covers the bottom strip while open.
    let panelHeightPx = 240;
    function applyPanelSize() {
      if (panelEl) panelEl.style.height = panelHeightPx + "px";
    }
    function setPanelHeight(px) {
      panelHeightPx = Math.min(Math.max(px, 96), Math.round(window.innerHeight * 0.7));
      applyPanelSize();
    }
    function togglePanel(hide) {
      if (!panelEl) return;
      const willHide = hide !== undefined ? hide : !panelEl.classList.contains("collapsed");
      panelEl.classList.toggle("collapsed", willHide);
      if (panelChevron) panelChevron.textContent = willHide ? "Up" : "Down";
      if (!willHide) focusTerminal();
    }

    if (termForm) {
      termForm.addEventListener("submit", function (e) {
        e.preventDefault();
        const cmd = termIn.value.trim();
        if (!cmd) return;
        if (termHistory[termHistory.length - 1] !== cmd) termHistory.push(cmd);
        termHistoryIdx = termHistory.length;
        termIn.value = "";
        runCommand(cmd);
      });
    }
    if (termIn) {
      termIn.addEventListener("keydown", function (e) {
        if (e.key === "ArrowUp") {
          e.preventDefault();
          if (termHistory.length) {
            termHistoryIdx = Math.max(0, termHistoryIdx - 1);
            termIn.value = termHistory[termHistoryIdx] || "";
          }
        } else if (e.key === "ArrowDown") {
          e.preventDefault();
          if (termHistory.length) {
            termHistoryIdx = Math.min(termHistory.length, termHistoryIdx + 1);
            termIn.value = termHistory[termHistoryIdx] || "";
          }
        } else if (e.key === "Escape") {
          termIn.value = "";
        }
      });
    }
    if (panelResizer) {
      let dragging = false;
      panelResizer.addEventListener("mousedown", function (e) {
        dragging = true;
        e.preventDefault();
      });
      window.addEventListener("mousemove", function (e) {
        if (!dragging || !panelEl) return;
        setPanelHeight(window.innerHeight - e.clientY);
      });
      window.addEventListener("mouseup", function () { dragging = false; });
    }
    window.addEventListener("keydown", function (e) {
      if ((e.ctrlKey || e.metaKey) && e.key === "\u0060") {
        e.preventDefault();
        togglePanel();
      }
    });

    appendOut("Terminal \u2014 commands run in the project directory. Ctrl+Backtick toggles, drag the top edge to resize.", "terminal-warn");
    // The 'panel=0' URL query boots with the terminal collapsed (E2E + clean-canvas view).
    const startHidden = new URLSearchParams(window.location.search).get("panel") === "0";
    panelEl.classList.toggle("collapsed", startHidden);
    if (panelChevron) panelChevron.textContent = startHidden ? "Up" : "Down";
    applyPanelSize();
    (async function () {
      try {
        const res = await fetch("/__nova_api/terminal", {
          method: "POST",
          headers: Object.assign({ "Content-Type": "application/json" }, capHeaders()),
          body: JSON.stringify({ command: "cd" })
        });
        const data = await res.json();
        if (data.cwd) updatePrompt(data.cwd);
      } catch (err) {}
    })();
    window.focusTerminal = focusTerminal;
    window.clearTerminal = clearTerminal;
    window.togglePanel = togglePanel;
    };
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", panelBoot);
    } else {
      panelBoot();
    }

    // Studio boots in "Code + Browser" (split): code in one bar, the preview
    // in the other; Ctrl+1/2/3 or the buttons switch any time.
    setViewMode('split', document.getElementById('btn-view-split'));

    loadProject();
    loadLibrary();
    setInterval(pollStatus, 5000);
    window.addEventListener('resize', () => {
      if (typeof updateCanvasSimulator === 'function') {
        if (currentZoomMode === 'fit' || currentDevicePreset === 'responsive') {
          updateCanvasSimulator();
        }
      }
    });
    setTimeout(() => {
      if (typeof updateCanvasSimulator === 'function') {
        updateCanvasSimulator();
      }
    }, 100);
  </script>
    <style>
      /* VS Code-style bottom panel: Terminal bar with adjustable height */
      #nova-bottom-panel {
        position: fixed; left: 0; right: 0; bottom: 0; z-index: 900;
        display: flex; flex-direction: column;
        height: 240px; min-height: 96px; max-height: 70vh;
        background: #181818; border-top: 1px solid #2b2b2b;
        font-family: ui-monospace, Consolas, monospace; font-size: 12px;
        box-shadow: 0 -4px 16px rgba(0,0,0,.35);
      }
      #panel-resizer { height: 4px; cursor: ns-resize; background: transparent; flex: none; }
      #panel-resizer:hover { background: #3b82f6; }
      .panel-header { display: flex; align-items: center; gap: 10px; padding: 2px 12px; border-bottom: 1px solid #2b2b2b; flex: none; }
      .panel-tab { color: #e6e6e6; font-weight: 600; font-size: 11px; letter-spacing: .06em; cursor: pointer; padding: 4px 2px; }
      .panel-spacer { flex: 1; }
      .panel-btn { background: none; border: none; color: #9d9d9d; cursor: pointer; font-size: 11px; padding: 2px 6px; border-radius: 4px; }
      .panel-btn:hover { background: #2b2b2b; color: #e6e6e6; }
      #term-out { flex: 1; overflow: auto; margin: 0; padding: 8px 12px 2px; color: #cccccc; white-space: pre-wrap; word-break: break-word; }
      .terminal-cmd { color: #9cdcfe; }
      .terminal-warn { color: #f0c674; }
      .terminal-input-row { display: flex; align-items: center; gap: 8px; padding: 4px 12px 8px; flex: none; }
      .terminal-prompt { color: #7ec45e; white-space: nowrap; }
      .terminal-input { flex: 1; background: #1e1e1e; border: 1px solid #2b2b2b; color: #e6e6e6; padding: 5px 8px; border-radius: 6px; font: inherit; outline: none; }
      .terminal-input:focus { border-color: #3b82f6; }
      #nova-bottom-panel.collapsed { height: 0 !important; min-height: 0; overflow: hidden; border-top: none; box-shadow: none; }
    </style>
    <div id="nova-bottom-panel">
      <div id="panel-resizer" title="Drag to resize (Ctrl+Backtick toggles)"></div>
      <div class="panel-header">
        <span class="panel-tab active" id="panel-tab-terminal" onclick="focusTerminal()">TERMINAL</span>
        <span class="panel-spacer"></span>
        <button class="panel-btn" onclick="clearTerminal()">Clear</button>
        <button class="panel-btn" onclick="togglePanel(true)" id="panel-chevron" title="Hide panel (Ctrl+Backtick)">Down</button>
      </div>
      <pre id="term-out" aria-live="polite"></pre>
      <form id="term-form" class="terminal-input-row">
        <span class="terminal-prompt" id="term-prompt">&gt;</span>
        <input id="term-in" class="terminal-input" autocomplete="off" spellcheck="false" placeholder="Run a command in the project (nova build --minify, git status, cd src)" />
      </form>
    </div>
</body>
</html>`;
}

const API_CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
};

/** The paths that serve the Studio shell. */
const STUDIO_PATHS = new Set(["/__nova_studio", "/studio"]);

/**
 * The Content-Security-Policy of the previewed page (GAP-SEC-04, PRV-7).
 *
 * The compiled app needs inline scripts (the action dispatcher) and inline
 * styles (the compiled CSS); it never evaluates code, so `unsafe-eval` is not
 * needed. Everything else is restricted to the dev server itself, and the
 * preview may not frame other pages or navigate the top window.
 */
const PREVIEW_CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "media-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "frame-ancestors 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
].join("; ");

/**
 * The security headers of the previewed page (GAP-SEC-04, PRV-7).
 */
const PREVIEW_HEADERS: Record<string, string> = {
  "Content-Security-Policy": PREVIEW_CSP,
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "same-origin",
};

/**
 * Build the content security policy of a project.
 *
 * The default is the strict one: the page may only talk to the dev server
 * itself. A project that calls an API of its own (a CMS, a backend) declares
 * the origins it needs in `settings.csp` - and only those are added.
 */
export function buildPreviewCsp(manifest?: {
  settings?: { csp?: { connectSrc?: string[]; imgSrc?: string[]; mediaSrc?: string[]; fontSrc?: string[]; scriptSrc?: string[] } };
}): string {
  const csp = manifest?.settings?.csp;
  if (!csp) return PREVIEW_CSP;

  const extend = (base: string, origins: string[] | undefined): string => {
    if (!origins || origins.length === 0) return base;
    const extra = origins.map((origin) => origin.trim()).filter(Boolean);
    if (extra.length === 0) return base;
    return `${base} ${extra.join(" ")}`;
  };

  const directives: string[] = [];
  for (const directive of PREVIEW_CSP.split("; ")) {
    const [name, ...values] = directive.split(" ");
    switch (name) {
      case "connect-src":
        directives.push(extend(directive, csp.connectSrc));
        break;
      case "img-src":
        directives.push(extend(directive, csp.imgSrc));
        break;
      case "media-src":
        directives.push(extend(directive, csp.mediaSrc));
        break;
      case "font-src":
        directives.push(extend(directive, csp.fontSrc));
        break;
      case "script-src":
        directives.push(extend(directive, csp.scriptSrc));
        break;
      default:
        directives.push(directive);
    }
  }
  return directives.join("; ");
}

// ---------------------------------------------------------------------------
// F-63: per-branch preview environments (Phase 6)
// ---------------------------------------------------------------------------

/** Where a project keeps its per-branch preview exports (F-63). */
export const PREVIEW_ENVIRONMENTS_DIR = path.join(".nova", "previews");
/** The metadata file a branch preview export writes next to its site. */
export const PREVIEW_METADATA_FILE = "nova.preview.json";

export interface PreviewMetadata {
  /** The git branch this preview was exported from. */
  branch: string;
  /** When the export was produced (ISO). */
  exportedAt: string;
  /** The commit the export was built from, when git was available. */
  commit?: string;
}

export interface BranchPreview {
  /** The branch the preview was exported for. */
  branch: string;
  /** The directory-relative path under the project (`dist`-style arg). */
  relativeDir: string;
  /** Whether an exported `index.html` is present. */
  hasSite: boolean;
  /** When it was exported, from the metadata (undefined when stale). */
  exportedAt?: string;
}

/** Turn a branch name into a filesystem-safe directory slug (F-63). */
export function slugifyBranch(branch: string): string {
  const slug = branch
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return slug || "branch";
}

/**
 * The current git branch of a project (F-63). Git is optional: a project
 * outside a repository previews as `main` instead of failing.
 */
export function loadGitBranch(projectDir: string): { branch: string; commit?: string } {
  try {
    const branch = execFileSync("git", ["-C", path.resolve(projectDir), "rev-parse", "--abbrev-ref", "HEAD"], {
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5000,
    }).trim();
    if (!branch || branch === "HEAD") return { branch: "main" };
    let commit: string | undefined;
    try {
      commit = execFileSync("git", ["-C", path.resolve(projectDir), "rev-parse", "--short", "HEAD"], {
        encoding: "utf-8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 5000,
      }).trim();
    } catch {
      commit = undefined;
    }
    return { branch, commit };
  } catch {
    return { branch: "main" };
  }
}

/** The directory a branch preview exports into, relative to the project. */
export function branchPreviewDir(branch: string): string {
  return path.join(PREVIEW_ENVIRONMENTS_DIR, slugifyBranch(branch));
}

/** Every recorded branch preview of a project, stale exports included. */
export function listBranchPreviews(projectDir: string): BranchPreview[] {
  const root = path.join(path.resolve(projectDir), PREVIEW_ENVIRONMENTS_DIR);
  if (!fs.existsSync(root)) return [];
  const previews: BranchPreview[] = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const relativeDir = path.join(PREVIEW_ENVIRONMENTS_DIR, entry.name).replace(/\\/g, "/");
    const dir = path.join(root, entry.name);
    let metadata: PreviewMetadata | undefined;
    try {
      metadata = JSON.parse(fs.readFileSync(path.join(dir, PREVIEW_METADATA_FILE), "utf-8")) as PreviewMetadata;
    } catch {
      metadata = undefined;
    }
    previews.push({
      branch: metadata?.branch ?? entry.name,
      relativeDir,
      hasSite: fs.existsSync(path.join(dir, "index.html")),
      exportedAt: metadata?.exportedAt,
    });
  }
  return previews.sort((a, b) => (a.branch < b.branch ? -1 : a.branch > b.branch ? 1 : 0));
}

/** Write the metadata of a branch preview export (F-63). */
export function writePreviewMetadata(previewDir: string, metadata: PreviewMetadata): void {
  fs.writeFileSync(path.join(previewDir, PREVIEW_METADATA_FILE), `${JSON.stringify(metadata, null, 2)}\n`, "utf-8");
}

/**
 * A static server for one exported branch preview (F-63).
 *
 * It serves the exported files with the same security headers the DevServer
 * serves preview pages with - a preview artifact is untrusted output too -
 * and it refuses to escape its root. No project sources, no watch, no
 * compilation: what was exported is what is shown.
 */
export class StaticPreviewServer {
  private server?: http.Server;
  private rootDir?: string;
  private host = "127.0.0.1";
  /** The port the server bound (filled by start). */
  public port = 0;

  public start(rootDir: string, port = 0): Promise<number> {
    const resolvedRoot = path.resolve(rootDir);
    if (!fs.existsSync(path.join(resolvedRoot, "index.html"))) {
      return Promise.reject(new Error(`No exported site to preview in ${resolvedRoot} (missing index.html)`));
    }
    this.rootDir = resolvedRoot;
    let manifest: BuildManifest | undefined;
    try {
      manifest = readBuildManifest(resolvedRoot);
    } catch {
      manifest = undefined;
    }
    const headers = previewHeadersFor(manifest as never);
    const server = http.createServer((req, res) => {
      if (req.method !== "GET" && req.method !== "HEAD") {
        res.writeHead(405, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Method not allowed");
        return;
      }
      try {
        const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
        let pathname = decodeURIComponent(url.pathname);
        if (pathname === "/" || pathname.endsWith("/")) pathname += "index.html";
        const resolved = path.resolve(resolvedRoot, "." + pathname);
        // The servee never escapes the preview root (traversal defense).
        if (resolved !== resolvedRoot && !resolved.startsWith(resolvedRoot + path.sep)) {
          res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("Forbidden");
          return;
        }
        if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
          res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("Not found");
          return;
        }
        const ext = path.extname(resolved).slice(1).toLowerCase();
        const mime =
          ext === "html" || ext === "htm"
            ? "text/html"
            : (ASSET_MIME_TYPES as Record<string, string>)[ext] ?? "application/octet-stream";
        res.writeHead(200, { "Content-Type": `${mime}; charset=utf-8`, ...headers });
        res.end(req.method === "HEAD" ? undefined : fs.readFileSync(resolved));
      } catch (err) {
        res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
        res.end(`Preview error: ${err instanceof Error ? err.message : String(err)}`);
      }
    });
    this.server = server;
    return new Promise((resolve, reject) => {
      server.once("error", (err) => reject(err));
      server.listen(port, this.host, () => {
        const address = server.address();
        this.port = typeof address === "object" && address?.port ? address.port : port;
        resolve(this.port);
      });
    });
  }

  public close(): Promise<void> {
    const server = this.server;
    if (!server) return Promise.resolve();
    this.server = undefined;
    this.rootDir = undefined;
    return new Promise((resolve) => server.close(() => resolve()));
  }

  /** The root the server was started with (for tests and the CLI output). */
  public getRootDir(): string | undefined {
    return this.rootDir;
  }
}

/** The security headers of the previewed page, for a project. */
function previewHeadersFor(manifest?: {
  settings?: { csp?: Record<string, string[] | undefined> };
}): Record<string, string> {
  return {
    ...PREVIEW_HEADERS,
    "Content-Security-Policy": buildPreviewCsp(manifest as never),
  };
}

/**
 * The Content-Security-Policy of the Studio shell. The Studio may not embed
 * anything from the network and may not navigate the top window either.
 */
const STUDIO_CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "media-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "frame-src 'self'",
  "frame-ancestors 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
].join("; ");

/**
 * Is this request coming from the Studio (and not from the previewed site)?
 *
 * The Studio and the preview share one origin, so the *origin* cannot tell
 * them apart. Two headers can:
 *
 * - The `User-Agent` says whether this is a browser at all. A local tool
 *   (the CLI, curl, a test) is not a browser and cannot be the preview.
 * - The `Referer` says which page made the call. It is a forbidden header,
 *   so a page cannot forge it, and a browser sends it for a same-origin
 *   request.
 *
 * So: a browser request is only accepted when its Referer names the Studio.
 * A browser request without a Referer is refused - the caller asked for it
 * to be hidden, so it cannot be attributed to the Studio.
 */
export function isStudioRequest(req: http.IncomingMessage): boolean {
  const userAgent = String(req.headers["user-agent"] ?? "");
  const isBrowser = userAgent.includes("Mozilla/");
  if (!isBrowser) return true;

  const referer = req.headers.referer;
  if (!referer) return false;
  try {
    return STUDIO_PATHS.has(new URL(referer).pathname);
  } catch {
    return false;
  }
}

// Content types for project asset files served to the preview (AST-01).
const ASSET_MIME_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  svg: "image/svg+xml",
  bmp: "image/bmp",
  ico: "image/x-icon",
  mp4: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
  m4v: "video/mp4",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
  flac: "audio/flac",
  m4a: "audio/mp4",
  // ES modules (F-82 islands) are executed via import(), which requires a
  // JavaScript content type.
  js: "text/javascript",
  mjs: "text/javascript",
  // F-84: bundled stylesheets load through <link>.
  css: "text/css",
  woff: "font/woff",
  woff2: "font/woff2",
  ttf: "font/ttf",
  otf: "font/otf",
  // F-56: 3D model containers.
  glb: "model/gltf-binary",
  gltf: "model/gltf+json",
  ktx2: "image/ktx2",
};

/** Max size of a single asset upload via the Studio API (64 MB). */
const MAX_ASSET_UPLOAD_BYTES = 64 * 1024 * 1024;

// ---------------------------------------------------------------------------
// The component library (the Studio's drop-in page sections)
//
// Every entry is a real `.nv` snippet in the bare auto-entry, so the same text
// a user would type is what the palette inserts. The server parses it on
// request (`POST /__nova_api/snippet`) and hands the Studio a fresh node tree,
// so inserting twice duplicates cleanly instead of colliding on ids.
// ---------------------------------------------------------------------------

export const STUDIO_COMPONENT_LIBRARY: Record<string, string> = {
  "Hero section": `view(class: "hero", style_padding: "4rem 2rem", style_text_align: "center", style_background: "linear-gradient(160deg, #0f172a, #1e293b)", style_color: "#f8fafc") {
  h1 "Your headline here"
  text "A short supporting sentence that sells the idea."
  btn(class: "btn-primary", style_padding: "0.75rem 1.5rem", style_border_radius: "8px", style_background: "#3b82f6", style_color: "#fff", style_border: "none") "Get started"
}`,
  "Feature grid": `view(class: "features", style_display: "grid", style_grid_template_columns: "repeat(3, 1fr)", style_gap: "1.5rem", style_padding: "2rem") {
  view(class: "feature", style_padding: "1.5rem", style_border: "1px solid #e2e8f0", style_border_radius: "12px") {
    h3 "Feature one"
    text "Explain the benefit in one line."
  }
  view(class: "feature", style_padding: "1.5rem", style_border: "1px solid #e2e8f0", style_border_radius: "12px") {
    h3 "Feature two"
    text "Explain the benefit in one line."
  }
  view(class: "feature", style_padding: "1.5rem", style_border: "1px solid #e2e8f0", style_border_radius: "12px") {
    h3 "Feature three"
    text "Explain the benefit in one line."
  }
}`,
  "Nav bar": `nav(class: "navbar", style_display: "flex", style_align_items: "center", style_justify_content: "space-between", style_padding: "1rem 2rem", style_border_bottom: "1px solid #e2e8f0") {
  text(class: "brand", style_font_weight: "700") "Brand"
  view(class: "links", style_display: "flex", style_gap: "1rem") {
    link(href: "#") "Home"
    link(href: "#") "Features"
    link(href: "#") "Pricing"
  }
}`,
  "Pricing card": `view(class: "pricing", style_max_width: "22rem", style_margin: "0 auto", style_padding: "2rem", style_border: "1px solid #e2e8f0", style_border_radius: "12px", style_text_align: "center") {
  h3 "Pro plan"
  text(class: "price", style_font_size: "2rem", style_font_weight: "700") "$29/mo"
  list {
    item "Everything in Starter"
    item "Priority support"
    item "Unlimited pages"
  }
  btn(class: "btn-primary", style_padding: "0.75rem 1.5rem", style_border_radius: "8px", style_background: "#3b82f6", style_color: "#fff", style_border: "none") "Choose Pro"
}`,
  "Contact form": `form(action: "/api/contact", result: "contactResult", class: "contact", style_max_width: "24rem", style_margin: "0 auto", style_padding: "2rem", style_border: "1px solid #e2e8f0", style_border_radius: "12px") {
  field(label: "Name", name: "name")
  field(label: "Email", name: "email", type: "email")
  field(label: "Message", name: "message", type: "textarea")
  btn "Send"
}`,
  "Footer bar": `footer(class: "footer", style_padding: "2rem", style_text_align: "center", style_border_top: "1px solid #e2e8f0", style_color: "#64748b") {
  text "© 2026 Your Company. All rights reserved."
}`,
  "CTA banner": `view(class: "cta", style_padding: "3rem 2rem", style_text_align: "center", style_background: "#1e293b", style_color: "#f8fafc") {
  h2 "Ready to start?"
  text "Join thousands of builders shipping faster."
  btn(class: "btn-primary", style_padding: "0.75rem 1.5rem", style_border_radius: "8px", style_background: "#10b981", style_color: "#fff", style_border: "none") "Sign up free"
}`,
  "Image + text": `view(class: "media-block", style_display: "flex", style_gap: "2rem", style_align_items: "center", style_padding: "2rem") {
  image(src: "assets/photo.jpg", alt: "Describe the photo", class: "photo", style_max_width: "40%", style_border_radius: "12px")
  view(class: "copy") {
    h3 "A caption that explains"
    text "Two or three sentences that give the image context."
  }
}`,
};

/** The bucket in the Library grid a snippet shows under. */
function libraryCategoryOf(name: string, _source: string): string {
  if (/nav|footer/i.test(name)) return "Layout";
  if (/form/i.test(name)) return "Forms";
  if (/pricing|cta|hero/i.test(name)) return "Marketing";
  return "Content";
}

/** Fresh, collision-free ids for a snippet parsed off disk (two inserts must not share ids). */
function STUDIO_DUPLICATE_ID_REGENERATOR(root: ElementNode): ElementNode {
  const stamp = Date.now().toString(36);
  let counter = 0;
  const walk = (node: ElementNode): ElementNode => {
    node.id = `lib-${stamp}-${counter++}-${node.tag || "node"}`;
    node.children = (node.children || []).map((child) =>
      typeof child === "string" ? child : walk(child)
    );
    return node;
  };
  return walk(root);
}

export class DevServer {
  private server?: http.Server;
  private currentVersion = 1;
  private compiler = new WebCompiler();
  private sseClients: Set<http.ServerResponse> = new Set();
  private lastGoodHtmlByRoute = new Map<string, string>();
  private boundPort = 0;
  public readonly host = "127.0.0.1";
  /**
   * The fetch the font downloader uses. It is a seam for the tests: no test
   * ever touches the network.
   */
  public fontFetchImpl?: typeof fetch;
  /** The sandboxed plugin host (EXT-01 Phase 2b). */
  private pluginHost?: PluginHost;
  /**
   * The plugin hot-reload bus: every listener is an open
   * `/__nova_api/plugin/hot-reload` SSE connection, and every successful
   * asset import/remove is broadcast to all of them (the `PluginHotReloadEvent`
   * shape from `@nova/plugins`).
   */
  private hotReloadListeners = new Set<(event: PluginHotReloadEvent) => void>();

  /** Subscribe to the plugin hot-reload channel; returns the unsubscribe fn. */
  subscribePluginHotReload(listener: (event: PluginHotReloadEvent) => void): () => void {
    this.hotReloadListeners.add(listener);
    return () => {
      this.hotReloadListeners.delete(listener);
    };
  }

  /** Broadcast an asset change to every plugin hot-reload consumer. */
  private broadcastAssetChanged(action: "import" | "remove", changedPath: string): void {
    const event: PluginHotReloadEvent = { pluginId: "assets", action, path: changedPath };
    for (const listener of [...this.hotReloadListeners]) {
      try {
        listener(event);
      } catch {
        // A dead listener must not break the others.
        this.hotReloadListeners.delete(listener);
      }
    }
    // The SDK-side sinks (the example plugins shipped with the SDK) react
    // to the same event. The install is idempotent — the sink registry
    // dedupes the identical hook functions — so it can be ensured here.
    installExamplePluginHooks();
    emitHotReloadEvent(event);
  }

  private getLastGoodHtml(routeKey: string): string | undefined {
    return this.lastGoodHtmlByRoute.get(routeKey);
  }

  private setLastGoodHtml(routeKey: string, html: string): void {
    this.lastGoodHtmlByRoute.delete(routeKey);
    this.lastGoodHtmlByRoute.set(routeKey, html);
    if (this.lastGoodHtmlByRoute.size > 64) {
      const oldest = this.lastGoodHtmlByRoute.keys().next().value;
      if (oldest !== undefined) this.lastGoodHtmlByRoute.delete(oldest);
    }
  }

  // Document & project tracking
  private projectDir?: string;
  private entryFilePath?: string;
  private entryComponentName = "App";
  private entryComponentProps?: any[];
  private entryComponentState?: any[];
  private currentDocument?: ProjectDocument;
  private manifest?: NovaProjectManifest;
  /** The API contract of the project: what each endpoint returns. */
  private contract?: NovaContract;
  private projectMotion?: MotionDocument;
  private latestDiagnostics: Diagnostic[] = [];
  private readonly analysisScheduler = new AnalysisScheduler();
  /**
   * Project pipeline runs in a child process (GAP-RT-01 Phase C) so a large
   * project never blocks the event loop; the scheduler falls back to an
   * in-process run when the worker is unavailable.
   */
  private readonly pipelineScheduler = new PipelineScheduler({
    inlineRunner: (projectDir, options) => ProjectPipeline.runAsync(projectDir, options),
  });
  /**
   * Memory governor (RT-02). Under pressure it thins caches and releases
   * idle workers — it never touches project source files.
   */
  private readonly memoryGovernor = new MemoryGovernor({
    reducedRssBytes: PERFORMANCE_LIMITS.devServerRssBudgetMb * 0.8 * 1024 * 1024,
    criticalRssBytes: PERFORMANCE_LIMITS.devServerRssBudgetMb * 0.95 * 1024 * 1024,
    pollIntervalMs: 2000,
  });
  private governorConfigured = false;
  /** Runtime diagnostics (missing resources, worker crashes) surfaced to the user. */
  private readonly runtimeDiagnostics: Diagnostic[] = [];
  /** How many worker crashes have already been reported (avoid duplicates). */
  private reportedWorkerCrashes = 0;
  /**
   * Asset index scheduler (GAP-RT-01 Phase C): the asset scan hashes every
   * file, so it runs in a worker and the last index is served
   * stale-while-revalidate instead of blocking the event loop.
   */
  private readonly assetIndexScheduler = new AssetIndexScheduler();
  private lastAssetsDirStamp: number | null = null;
  /**
   * Cheap staleness guard for the asset index: the mtime of the project's
   * assets directory changes whenever a file is added or removed externally
   * (without going through the import/remove API and without any SSE
   * watcher client connected), so the served index can refresh instead of
   * staying frozen.
   */
  private noteAssetsDirMtime(): void {
    if (!this.projectDir) return;
    try {
      const stamp = fs.statSync(path.join(this.projectDir, "assets")).mtimeMs;
      if (this.lastAssetsDirStamp !== null && stamp !== this.lastAssetsDirStamp) {
        this.assetIndexScheduler.invalidate(this.projectDir);
      }
      this.lastAssetsDirStamp = stamp;
    } catch {
      // No assets directory yet — nothing to stamp.
    }
  }
  /**
   * One media engine for the whole server (GAP-RT-01: "one governor").
   *
   * The image jobs run in a worker thread and the video jobs in a child
   * process, but they share one concurrency and memory budget and one
   * content-hash cache, so Nova never runs N encodes *and* M workers at once.
   * It is created on the first media job, so a server that never touches the
   * media pipeline never spawns a worker.
   */
  private mediaEngine?: MediaEngine;
  /**
   * F-83: one esbuild bundler for the whole server, created on the first
   * bundle. Bundled island/module entries land in the project asset store
   * (assets/bundles) under a content hash, so identical sources are reused.
   */
  private bundler?: Bundler;
  private lastInternalContent?: string;
  private lastInternalWriteTime?: number;
  /**
   * Per-file "agreed" source snapshot last known to be in sync between the
   * server and the in-Studio editor. Used as the common ancestor for
   * conflict detection (GAP-EDT-03).
   */
  private sourceSessions = new Map<string, { base: string; hash: string }>();
  private recoveryReport: RecoveryReport = { recovered: [], failed: [] };
  /** F-66: request/operation/error counters surfaced on the status page. */
  private startedAtMs = Date.now();
  private requestCount = 0;
  private apiOpsServed = 0;
  private sseReflows = 0;
  private errorCount = 0;
  private lastErrorSummary?: string;
  /** F-65: the bounded ring buffer of client telemetry forwarded by the runtime. */
  private readonly telemetryEntries: TelemetryEntry[] = [];
  private telemetryDropped = 0;
  /** F-35: the bounded ring buffer of consented analytics events. */
  private readonly analyticsEntries: AnalyticsEvent[] = [];
  private analyticsDropped = 0;
  /** F-35: the total number of strings redacted at ingestion time. */
  private analyticsRedacted = 0;
  /** F-35: consensual page views per route. */
  private readonly pageviewTotals = new Map<string, number>();
  /** F-64: the deploy environment injected into the pages the server serves. */
  private deployEnv?: { environment: string; vars: Record<string, string> };
  /** F-31: the Studio capability tokens that are currently accepted. */
  private readonly capabilityTokens = new Map<string, { issuedAt: number; expiresAt: number }>();
  /** F-31: opt-in — until `enableCapabilityGating`, the Studio API stays open (tests rely on it). */
  private capabilityGating = false;
  /** GAP-SEC-04 Phase B: require the token on reads as well, not only mutations. */
  private capabilityGateReads = false;
  /** GAP-SEC-04 Phase B: the Studio <-> separate-preview relay (SSE + POST). */
  private readonly previewRelay = new Map<"studio" | "preview", Set<http.ServerResponse>>();
  /** The Studio terminal session working directory (persisted cd). */
  private terminalCwd?: string;
  private capabilityDenied = 0;
  /** F-67 v1: the bounded replay sessions of this server run. */
  private readonly replaySessions: ReplaySession[] = [];
  private replayDropped = 0;
  private replayRedacted = 0;
  /** F-67 v1: dev override - `nova dev --replay` enables recording for the preview. */
  private replayRecordingEnabled = false;

  /** Report from crash-recovery reconciliation performed at startup. */
  public getRecoveryReport(): RecoveryReport {
    return this.recoveryReport;
  }

  /**
   * The deploy environment whose variables the served pages read (F-64).
   * `nova dev` passes the environment from `nova.deploy.toml`; the deployed
   * site gets the same variables through `applyEnvironmentConfig`, so
   * `getFlag()` behaves identically in preview and production.
   */
  public setDeployEnvironment(environment: string, vars: Record<string, string>): void {
    this.deployEnv = {
      environment: String(environment),
      vars: Object.fromEntries(
        Object.entries(vars ?? {}).map(([key, value]) => [String(key), String(value)])
      ),
    };
  }

  /** The env-config script to inject into a served page (F-64), if any. */
  private injectEnvConfig(html: string): string {
    if (!this.deployEnv) return html;
    // The guard matches the injection itself, not the flag runtime's
    // `window.__NOVA_ENV__` read, so an already-injected page is untouched.
    if (html.includes("window.__NOVA_ENV__=")) return html;
    const script = novaEnvScript(this.deployEnv.environment, this.deployEnv.vars);
    if (html.includes("</head>")) return html.replace("</head>", `${script}\n</head>`);
    return script + html;
  }

  // -------------------------------------------------------------------------
  // F-31: Studio capability gating
  //
  // A Nova server binds localhost only, but any program on the machine can
  // reach http://127.0.0.1:PORT — so the Studio's write endpoints (save,
  // undo, file import, ...) are open to a drive-by page. With gating enabled
  // (opt-in: `nova dev` turns it on), every mutation call must carry the
  // capability token the server injected into the Studio page itself; a page
  // in another origin cannot read that token, and cannot forge it.
  // -------------------------------------------------------------------------

  /** The lifetime of a capability token. Sliding: used studio sessions renew it. */
  private static readonly CAPABILITY_TTL_MS = 12 * 60 * 60 * 1000;

  /** Opt in: generate the Studio's capability token. */
  public enableCapabilityGating(options: { gateReads?: boolean } = {}): void {
    if (this.capabilityTokens.size === 0) {
      this.issueCapabilityToken();
    }
    this.capabilityGating = true;
    if (options.gateReads === true) this.capabilityGateReads = true;
  }

  /**
   * F-67 v1: opt in to replay recording for every page this server serves -
   * `nova dev --replay`. The client runtime still demands the visitor's
   * consent; this only puts the boot config on the page.
   */
  public enableReplayRecording(): void {
    this.replayRecordingEnabled = true;
  }

  /** The replay snapshot (F-67 v1) for the observability endpoints. */
  public getReplayStats(): {
    sessions: ReplaySessionSummary[];
    dropped: number;
    redacted: number;
    events: number;
  } {
    const sessions = this.replaySessions.map((session) => ({
      id: session.id,
      startedAt: session.startedAt,
      endedAt: session.endedAt,
      routes: session.routes ?? [],
      events: session.events.length,
      dropped: session.dropped,
      redacted: session.redacted,
    }));
    return {
      sessions,
      dropped: this.replayDropped,
      redacted: this.replayRedacted,
      events: this.replaySessions.reduce((sum, session) => sum + session.events.length, 0),
    };
  }

  /** One session's full event stream, for the replay inspector UI. */
  public getReplaySession(id: string): ReplaySession | undefined {
    return this.replaySessions.find((session) => session.id === id);
  }

  /** The current snapshot for /status and for the tests. */
  public getCapabilityStats(): {
    enabled: boolean;
    tokens: number;
    denied: number;
  } {
    return {
      enabled: this.capabilityGating,
      tokens: this.pruneCapabilityTokens(),
      denied: this.capabilityDenied,
    };
  }

  public isCapabilityGatingEnabled(): boolean {
    return this.capabilityGating;
  }

  private issueCapabilityToken(): string {
    const token =
      crypto.randomBytes(32).toString("base64");
    const now = Date.now();
    this.capabilityTokens.set(token, {
      issuedAt: now,
      expiresAt: now + DevServer.CAPABILITY_TTL_MS,
    });
    return token;
  }

  private pruneCapabilityTokens(): number {
    const now = Date.now();
    for (const [token, meta] of this.capabilityTokens) {
      if (meta.expiresAt <= now) this.capabilityTokens.delete(token);
    }
    return this.capabilityTokens.size;
  }

  /** The `<script>` fused into the Studio page when gating is on (F-31). */
  private injectCapabilityScript(html: string): string {
    if (!this.capabilityGating) return html;
    this.pruneCapabilityTokens();
    if (this.capabilityTokens.size === 0) this.issueCapabilityToken();
    const [token] = this.capabilityTokens.keys();
    const script =
      '<script>window.__NOVA_CAPABILITY__=' + JSON.stringify(token) + ';</script>';
    // The token must land before the Studio's own scripts: the cap-fetch
    // wrapper reads `window.__NOVA_CAPABILITY__` when the page parses.
    if (html.includes("<head>")) {
      return html.replace("<head>", `<head>${script}`);
    }
    return script + html;
  }

  /**
   * Is this request allowed to mutate the project? (F-31)
   * Returns `null` when the caller may proceed; otherwise a reader that is
   * already bound to a 401 response.
   */
  private checkStudioCapability(req: http.IncomingMessage): { status: number; error: string } | null {
    if (!this.capabilityGating) return null;
    this.pruneCapabilityTokens();
    const header = req.headers["x-nova-capability"];
    let token = typeof header === "string" ? header : Array.isArray(header) ? header[0] : undefined;
    if (!token && req.method === "GET") {
      // EventSource cannot set headers; the Studio passes the token in the
      // query string for its read-only watch stream.
      try {
        token = new URL(req.url ?? "/", "http://127.0.0.1").searchParams.get("capability") ?? undefined;
      } catch {}
    }
    if (token) {
      const meta = this.capabilityTokens.get(token);
      if (meta) {
        // Sliding renewal: an active Studio session never trips mid-save.
        meta.expiresAt = Date.now() + DevServer.CAPABILITY_TTL_MS;
        return null;
      }
    }
    this.capabilityDenied++;
    return {
      status: 401,
      error: token ? "Unknown or expired capability token" : "Capability token required",
    };
  }

  /** Send the 401 above, or let the caller continue when the check passed. */
  private maybeRespondCapability(req: http.IncomingMessage, res: http.ServerResponse): boolean {
    const denial = this.checkStudioCapability(req);
    if (!denial) return false;
    res.writeHead(denial.status, {
      "Content-Type": "application/json; charset=utf-8",
      ...API_CORS_HEADERS,
    });
    res.end(JSON.stringify({ success: false, error: denial.error }));
    return true;
  }

  /**
   * GAP-SEC-04 Phase B / F-76: a tiny relay between the Studio and the
   * preview when they run in separate windows. The preview gets its own
   * origin (the sidecar's proxy), so BroadcastChannel and direct DOM access
   * do not cross; the relay only carries canvas messages, never project data.
   * It is deliberately outside `/__nova_api/`, so the preview never needs -
   * and never gets - a capability token.
   */
  private async handlePreviewRelay(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    urlPath: string
  ): Promise<boolean> {
    if (urlPath === "/__nova_preview/events") {
      if (req.method !== "GET") {
        res.writeHead(405, { Allow: "GET" });
        res.end();
        return true;
      }
      const role = new URL(req.url ?? "/", "http://127.0.0.1").searchParams.get("role");
      if (role !== "studio" && role !== "preview") {
        res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("role must be 'studio' or 'preview'");
        return true;
      }
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      res.write(": connected\n\n");
      let clients = this.previewRelay.get(role);
      if (!clients) {
        clients = new Set();
        this.previewRelay.set(role, clients);
      }
      clients.add(res);
      req.on("close", () => {
        clients?.delete(res);
      });
      return true;
    }

    if (urlPath === "/__nova_preview/send") {
      if (req.method !== "POST") {
        res.writeHead(405, { Allow: "POST" });
        res.end();
        return true;
      }
      const length = Number(req.headers["content-length"] ?? 0);
      if (Number.isFinite(length) && length > 64 * 1024) {
        res.writeHead(413, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("message too large");
        return true;
      }
      let body: unknown;
      try {
        body = await readJsonBody(req);
      } catch {
        res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("invalid JSON");
        return true;
      }
      const envelope = body as { role?: unknown; message?: unknown } | null;
      const role = envelope?.role;
      const message = envelope?.message as { type?: unknown } | undefined;
      if (
        (role !== "studio" && role !== "preview") ||
        !message ||
        typeof message !== "object" ||
        typeof message.type !== "string"
      ) {
        res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("expected { role, message: { type } }");
        return true;
      }
      const target = role === "studio" ? "preview" : "studio";
      const payload = `data: ${JSON.stringify(message)}\n\n`;
      for (const client of this.previewRelay.get(target) ?? []) {
        try {
          client.write(payload);
        } catch {}
      }
      res.writeHead(204);
      res.end();
      return true;
    }

    return false;
  }

  /** The analytics snapshot (F-35) for the observability endpoints. */
  public getAnalyticsStats(): {
    events: number;
    pageviews: number;
    dropped: number;
    redacted: number;
  } {
    let pageviews = 0;
    for (const count of this.pageviewTotals.values()) pageviews += count;
    return {
      events: this.analyticsEntries.length,
      pageviews,
      dropped: this.analyticsDropped,
      redacted: this.analyticsRedacted,
    };
  }

  /** F-66: the observability snapshot served at /__nova_api/status and /__nova_api/metrics. */
  public getObservabilityStats(): {
    uptimeSeconds: number;
    requests: number;
    apiOps: number;
    sseRefreshes: number;
    errors: number;
    lastError?: string;
    analytics: { events: number; pageviews: number; dropped: number; redacted: number };
  } {
    return {
      uptimeSeconds: Math.floor((Date.now() - this.startedAtMs) / 1000),
      requests: this.requestCount,
      apiOps: this.apiOpsServed,
      sseRefreshes: this.sseReflows,
      errors: this.errorCount,
      lastError: this.lastErrorSummary,
      analytics: this.getAnalyticsStats(),
    };
  }

  /**
   * The named metric entries for the F-66 metrics endpoint, built by
   * `@nova/metrics` from the live counters (uptime, requests, pipeline, ...).
   */
  public getMetricsSnapshot(): Metrics {
    return collectServerMetrics({
      uptimeMs: Math.max(0, Date.now() - this.startedAtMs),
      requests: this.requestCount,
      apiOps: this.apiOpsServed,
      sseRefreshes: this.sseReflows,
      errors: this.errorCount,
      lastError: this.lastErrorSummary,
      pipeline: this.pipelineScheduler.stats(),
      diagnostics: { count: this.latestDiagnostics.length },
    });
  }

  private recordServerError(error: unknown): void {
    this.errorCount++;
    if (this.lastErrorSummary !== undefined) return;
    const message = error instanceof Error ? error.message : String(error ?? "unknown error");
    this.lastErrorSummary = message.slice(0, 120);
  }

  private __probeNarrow(): void {
    const e = this.mediaEngine;
    if (e !== undefined) {
      e.close();
    }
  }

  /** Off-thread analysis scheduler (GAP-RT-01 Phase B). Exposed for tests/embedders. */
  public getAnalysisScheduler(): AnalysisScheduler {
    return this.analysisScheduler;
  }

  /**
   * The shared media engine (created on first use).
   *
   * Every media operation of the server goes through it, so they share one
   * governor and one cache. The memory governor can drop its cache under
   * pressure.
   */
  public getMediaEngine(): MediaEngine {
    if (!this.mediaEngine) {
      this.mediaEngine = createMediaEngine({
        // The media jobs are the heavy ones: they get their own slice of the
        // budget, and the server keeps serving the UI while they run.
        maxConcurrentJobs: 2,
        cacheBytes: 32 * 1024 * 1024,
      });
    }
    return this.mediaEngine;
  }

  /** The media engine, if one was created (for the status endpoint). */
  public getMediaEngineStats(): MediaEngineStats | undefined {
    return this.mediaEngine?.stats;
  }

  /** F-83: the shared esbuild bundler, created on the first bundle job. */
  public getBundler(): Bundler {
    if (!this.bundler) {
      this.bundler = new Bundler({ maxConcurrentJobs: 2, cacheBytes: 32 * 1024 * 1024 });
    }
    return this.bundler;
  }

  /** F-83 bundler stats, if a bundle ever ran (for the status endpoint). */
  public getBundlerStats(): { entries: number; estimatedBytes: number } | undefined {
    if (!this.bundler) return undefined;
    return this.bundler.getStats();
  }

  /**
   * F-83: bundle a module entry against the project and store the result in
   * the project asset store (assets/bundles) under a content hash. Identical
   * sources + params are stored once, so repeated requests are cheap.
   */
  public async bundleSource(
    entry: string,
    params: BundleParams = {},
    options: { subdir?: string; token?: CancellationToken } = {}
  ): Promise<{ path: string; hash: string; bytes: number; cached: boolean; warnings: string[] }> {
    const projectDir = this.projectDir;
    if (!projectDir) {
      throw new Error("DevServer has no project directory; set one before bundling.");
    }
    const output = await this.getBundler().bundle(
      { kind: "bundle.entry", entry, params, token: options.token }
    );
    const baseName = path.basename(entry).replace(/\.[^.]+$/, "");
    const fileName = `${baseName}-${output.hash.slice(0, 12)}.js`;
    const stored = importAsset(projectDir, fileName, output.bytes, {
      subdir: options.subdir ?? "bundles",
    });
    return {
      path: `/${stored.path}`,
      hash: output.hash,
      bytes: output.bytes.length,
      cached: output.cached,
      warnings: output.meta?.warnings ?? [],
    };
  }

  /**
   * F-82: bundle every `widget` entry referenced by a compiled page and
   * rewrite the attributes to the stored bundle paths (/assets/bundles/...).
   * A bundling problem is fatal for the served page when the page cannot
   * mount its islands, so the caller surfaces diagnostics.
   */
  public async bundleIslandsInHtml(html: string): Promise<string> {
    const projectDir = this.projectDir;
    if (!projectDir) return html;
    // One bundle pipeline for every page producer (F-11 v3).
    return bundlePageIslands(projectDir, html, this.getBundler());
  }


  /** Run analysis for an arbitrary Nova document through the worker/inline scheduler. */
  public async analyzeSource(
    text: string,
    options: { uri?: string; version?: number; projectRevision?: number } = {}
  ): Promise<import("./analysis.js").AnalysisResult> {
    return this.analysisScheduler.analyze({
      uri: options.uri ?? this.entryFilePath ?? path.basename(this.entryComponentName || "App") + ".nv",
      text,
      version: options.version ?? this.currentVersion,
      projectRevision: options.projectRevision,
    });
  }

  /**
   * Crash-safe persistence for project files. Uses the transaction journal when
   * a project root is known so interrupted writes can be reconciled; falls back
   * to a plain atomic write for standalone files.
   */
  private persistProjectFile(targetPath: string, content: string): void {
    if (this.projectDir) {
      writeFileTransactional(this.projectDir, targetPath, content);
    } else {
      atomicWriteFileSync(targetPath, content);
    }
    this.recordSourceSession(targetPath, content);
  }

  /** Record the agreed base snapshot for a file after an authoritative write/read. */
  private recordSourceSession(targetPath: string, content: string): void {
    this.sourceSessions.set(targetPath, { base: content, hash: computeTextHash(content) });
  }

  private loadActiveDocument(): ProjectDocument | undefined {
    if (!this.entryFilePath || !fs.existsSync(this.entryFilePath)) {
      return undefined;
    }
    try {
      const source = fs.readFileSync(this.entryFilePath, "utf-8");
      const tokenizer = new Tokenizer(source);
      const tokens = tokenizer.tokenize();
      const parser = new Parser(tokens, this.entryFilePath, 1, this.currentVersion);
      const parseResult = parser.parse();
      this.latestDiagnostics = parseResult.diagnostics;
      this.recordSourceSession(this.entryFilePath, source);
      if (parseResult.componentName) {
        this.entryComponentName = parseResult.componentName;
      }
      this.entryComponentProps = parseResult.props;
      this.entryComponentState = parseResult.state;
      if (parseResult.root) {
        this.currentDocument = new ProjectDocument({
          uri: this.entryFilePath,
          version: this.currentVersion,
          root: parseResult.root,
        });
        this.lastInternalContent = source;
        return this.currentDocument;
      }
    } catch {}
    return undefined;
  }

  /**
   * Wire the memory governor (RT-02). Reducers only ever shed *caches and
   * workers* — the governor has no access to project source files, so
   * "reduced mode" can never damage a user's work.
   */
  private setupMemoryGovernor(): void {
    if (this.governorConfigured) return;
    this.governorConfigured = true;

    this.memoryGovernor.registerReducer({
      name: "render-fragment-cache",
      reduce: (level) => {
        const cache = ProjectPipeline.getMemoryCaches().render;
        if (!cache) return 0;
        // Reduced: halve it. Critical: drop it entirely.
        return level === "critical" ? cache.trim(0) : cache.trim(Math.floor(cache.estimatedBytes / 2));
      },
    });

    this.memoryGovernor.registerReducer({
      name: "parse-cache",
      reduce: (level) => {
        const cache = ProjectPipeline.getMemoryCaches().parse;
        if (!cache) return 0;
        return level === "critical" ? cache.trim(0) : cache.trim(Math.floor(cache.estimatedBytes / 2));
      },
    });

    this.memoryGovernor.registerReducer({
      name: "pipeline-worker",
      reduce: () => {
        this.pipelineScheduler.releaseWorker();
        return 0;
      },
    });

    this.memoryGovernor.registerReducer({
      name: "analysis-worker",
      reduce: () => {
        void this.analysisScheduler.releaseWorker();
        return 0;
      },
    });

    this.memoryGovernor.registerReducer({
      name: "media-cache",
      reduce: () => {
        // The media cache holds the encoded results of every job (a ladder, a
        // stream). They can be reproduced, so under pressure they go first.
        const engine = this.mediaEngine;
        if (!engine) return 0;
        return engine.clearCache();
      },
    });

    this.memoryGovernor.start();
  }

  /** Current memory-governor snapshot (exposed to the Studio and the API). */
  public getMemoryGovernorSnapshot(): MemoryGovernorSnapshot {
    return this.memoryGovernor.snapshot;
  }

  /**
   * The real-time streams of the project: the SSE endpoints whose events
   * invalidate the queries they name.
   */
  private realtimeConfig(): NovaRealtimeConfig | undefined {
    const streams = this.manifest?.realtime?.streams;
    if (!Array.isArray(streams) || streams.length === 0) return undefined;
    return { streams };
  }

  /**
   * Record a runtime/system diagnostic so it shows up in the Studio and in
   * `nova check` (the runtime diagnostics are surfaced on /status).
   */
  private recordRuntimeDiagnostic(code: string, message: string): void {
    this.runtimeDiagnostics.push({
      id: `diag-runtime-${code}-${this.runtimeDiagnostics.length}`,
      code,
      severity: "warning",
      impact: "degraded",
      recovery: "needs-user-action",
      origin: "nova-runtime",
      title: code === DiagnosticCodes.RUN_RESOURCE_FAILED ? "Resource failed to load" : "Runtime problem",
      message,
      fingerprint: `fp:${code}:${message.slice(0, 40)}`,
      projectRevision: this.currentVersion,
      primary: { uri: "", start: 0, end: 0 },
    });
    if (this.runtimeDiagnostics.length > 50) this.runtimeDiagnostics.shift();
  }

  /**
   * Build a synchronization diagnostic for a source file. The Studio shows
   * these next to the conflict panel, and `nova explain` documents them.
   */
  private makeSyncDiagnostic(code: string, fileName: string, message: string): Diagnostic {
    return {
      id: `diag-sync-${code}-${fileName}`,
      code,
      severity: "warning",
      impact: "degraded",
      recovery: "needs-user-action",
      origin: "nova-source-sync",
      title: code === DiagnosticCodes.SYNC_CONFLICT ? "Source conflict" : "Source changed externally",
      message,
      fingerprint: `fp:${code}:${fileName}`,
      projectRevision: this.currentVersion,
      primary: { uri: fileName, start: 0, end: 0 },
    };
  }

  /**
   * Build a media diagnostic for a failed media job: cancelled jobs and
   * unsupported/invalid media are distinct, catalogued outcomes.
   */
  private makeMediaDiagnostic(error: unknown, sourcePath?: string): Diagnostic {
    const message = error instanceof Error ? error.message : String(error);
    const cancelled = /cancel/i.test(message);
    const code = cancelled
      ? DiagnosticCodes.MEDIA_CANCELLED
      : DiagnosticCodes.MEDIA_UNSUPPORTED;
    return {
      id: `diag-media-${code}-${sourcePath ?? "media"}`,
      code,
      severity: "error",
      impact: "blocking",
      recovery: cancelled ? "continue" : "needs-user-action",
      origin: "nova-media",
      title: cancelled ? "Media job cancelled" : "Unsupported or invalid media",
      message: sourcePath
        ? `Media job for '${sourcePath}' failed: ${message}`
        : `Media job failed: ${message}`,
      fingerprint: `fp:${code}:${sourcePath ?? "media"}`,
      projectRevision: this.currentVersion,
      primary: { uri: sourcePath ?? "media", start: 0, end: 0 },
    };
  }

  public start(
    entryOrProject: string,
    port = 3000,
    host = "127.0.0.1",
    options: {
      allowExternal?: boolean;
      allowedHosts?: string[];
      /**
       * "Is this capability granted to this package?" The permission store
       * answers it; the plugin host asks it before every privileged call.
       */
      resolveCapability?: CapabilityResolver;
    } = {}
  ): Promise<number> {
    const isLoopback = host === "127.0.0.1" || host === "localhost" || host === "::1";
    if (!isLoopback && !options.allowExternal) {
      return Promise.reject(
        new Error(
          `Security violation: Binding to external host '${host}' is disabled by default. Explicitly set allowExternal: true to opt in.`
        )
      );
    }
    this.setupMemoryGovernor();

    const permittedHosts = new Set<string>([
      `127.0.0.1:${port}`,
      `localhost:${port}`,
      "127.0.0.1",
      "localhost",
      "::1",
      "[::1]",
      `::1:${port}`,
      `[::1]:${port}`,
      ...(options.allowedHosts ?? []),
    ]);

    // Determine project directory and manifest if available
    let projectDir: string | undefined;
    if (fs.existsSync(entryOrProject)) {
      if (fs.statSync(entryOrProject).isDirectory()) {
        projectDir = entryOrProject;
      } else {
        let curr = path.dirname(path.resolve(entryOrProject));
        for (let i = 0; i < 4; i++) {
          if (fs.existsSync(path.join(curr, "nova.project.json"))) {
            projectDir = curr;
            break;
          }
          const parent = path.dirname(curr);
          if (parent === curr) break;
          curr = parent;
        }
      }
    }

    if (projectDir && fs.existsSync(path.join(projectDir, "nova.project.json"))) {
      this.projectDir = projectDir;
    // The plugin host: every privileged call a plugin makes is checked
    // against the capabilities the project approved. An idle plugin's worker
    // is reaped after a minute (GAP-RT-01): a thread must not be a leak.
    this.pluginHost = new PluginHost({
      projectDir,
      resolveCapability: options.resolveCapability ?? (() => false),
      workerIdleTimeoutMs: PERFORMANCE_LIMITS.pluginWorkerIdleTimeoutMs,
    });

      // Reconcile any writes interrupted by a previous crash before reading anything.
      try {
        this.recoveryReport = recoverTransactions(projectDir);
      } catch {
        this.recoveryReport = { recovered: [], failed: [] };
      }
      for (const failed of this.recoveryReport.failed) {
        this.latestDiagnostics.push({
          id: `diag-journal-${failed.transactionId}`,
          code: DiagnosticCodes.SYS_JOURNAL_FAILED,
          severity: "error",
          impact: "degraded",
          recovery: "needs-user-action",
          origin: "nova-journal",
          title: "Recovery journal could not be committed",
          message: `Could not reconcile an interrupted write for '${failed.target || failed.transactionId}': ${failed.detail}`,
          fingerprint: `fp:${DiagnosticCodes.SYS_JOURNAL_FAILED}:${failed.transactionId}`,
          projectRevision: 1,
          primary: { uri: failed.target || "nova.project.json", start: 0, end: 0 },
        });
      }

      try {
        const raw = JSON.parse(fs.readFileSync(path.join(projectDir, "nova.project.json"), "utf-8"));
        const motionVal = validateMotion(raw && raw.motion, "nova.project.json");
        if (motionVal.valid) this.projectMotion = motionVal.motion;
        const vResult = validateProjectManifest(raw);
        if (vResult.manifest) {
          this.manifest = vResult.manifest;
          this.entryFilePath = assertPathInside(projectDir, this.manifest.entry, "Manifest entry");
          this.entryComponentName = path.basename(this.manifest.entry, path.extname(this.manifest.entry));
          // The API contract: the preview checks its answers against it too.
          const contractResult = loadProjectContract(projectDir, this.manifest.contract);
          if (contractResult.contract !== undefined) this.contract = contractResult.contract;
        } else if (raw && typeof raw.entry === "string") {
          this.entryFilePath = assertPathInside(projectDir, raw.entry, "Manifest entry");
          this.entryComponentName = path.basename(raw.entry, path.extname(raw.entry));
        }
      } catch {}
    } else if (fs.existsSync(entryOrProject) && !fs.statSync(entryOrProject).isDirectory()) {
      this.entryFilePath = path.resolve(entryOrProject);
      this.entryComponentName = path.basename(entryOrProject, path.extname(entryOrProject));
    }

    // Pre-load active document for instant Studio readiness
    this.loadActiveDocument();

    return new Promise((resolve, reject) => {
      this.server = http.createServer(async (req, res) => {
        const rawPath = req.url ? req.url.split("?")[0] : "/";
        // Decode percent-encoded path segments so routes with non-ASCII characters match.
        let parsedUrl = rawPath;
        try {
          parsedUrl = decodeURIComponent(rawPath);
        } catch {
          parsedUrl = rawPath;
        }
        this.requestCount++;

        // Host header validation
        const hostHeader = req.headers.host;
        if (hostHeader && !permittedHosts.has(hostHeader)) {
          res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("Forbidden: Invalid Host header.");
          return;
        }

        // Origin validation applies to ALL routes, including /__nova_api/*. Without this, any
        // malicious website could issue cross-origin requests to the loopback dev server and
        // read or mutate local project files.
        const originHeader = req.headers.origin;
        const isApiRoute = parsedUrl.startsWith("/__nova_api/");
        if (originHeader) {
          try {
            const originUrl = new URL(originHeader);
            // Only the server's **own** origins are trusted. "Some loopback
            // host" is not enough: another local dev server (or a page in the
            // desktop shell, whose origin is `tauri://localhost`) must not be
            // able to use Nova's API.
            const actualPort = this.boundPort || port;
            const trustedOrigin =
              originUrl.protocol === "http:" &&
              (originUrl.host === `127.0.0.1:${actualPort}` ||
                originUrl.host === `localhost:${actualPort}` ||
                originUrl.host === `[::1]:${actualPort}` ||
                originUrl.host === `${host}:${actualPort}`);
            if (!trustedOrigin) {
              res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
              res.end("Forbidden: Untrusted Origin.");
              return;
            }
            // Echo the exact trusted origin (never "*") so legitimate cross-origin callers work
            // without exposing the API to arbitrary websites.
            if (isApiRoute) {
              res.setHeader("Access-Control-Allow-Origin", originHeader);
              res.setHeader("Vary", "Origin");
            }
          } catch {
            res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
            res.end("Forbidden: Malformed Origin.");
            return;
          }
        }

        // Attach baseline CORS headers for all /__nova_api/* responses (ACAO added per-request above)
        if (isApiRoute) {
          for (const [k, v] of Object.entries(API_CORS_HEADERS)) {
            res.setHeader(k, v);
          }
        }

        // GAP-SEC-04: the Studio and the previewed site share one origin, so
        // the preview could call the API just like the Studio does. The
        // `Referer` separates them: it is a **forbidden header**, so a page
        // cannot forge it, and a browser always sends it for a same-origin
        // request. A browser request that does not come from the Studio is
        // refused; a request without browser headers (the CLI, curl, a test)
        // is not a browser request at all and stays allowed. The consented
        // recorders (F-67 replay, F-35 analytics) are the exception: their
        // ingestion arrives from the recording page's own browser by design
        // and accepts nothing but validated stream events.
        const recorderIngestion =
          req.method === "POST" &&
          (parsedUrl === "/__nova_api/replay" || parsedUrl === "/__nova_api/analytics");

        // The media image utilities (GAP-SEC-04 Phase B): the preview computes
        // LQIP placeholders and image facts for every local image. They are
        // pure read-and-compute calls (no project writes, no Studio state),
        // the same trust class the recorders are in.
        const pageImageUtility =
          req.method === "POST" &&
          (parsedUrl === "/__nova_api/media/lqip" || parsedUrl === "/__nova_api/media/image-info");
        if (isApiRoute && !recorderIngestion && !pageImageUtility && !isStudioRequest(req)) {
          res.writeHead(403, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
          res.end(
            JSON.stringify({
              success: false,
              error:
                "Forbidden: the preview may not use Nova's API. The preview and the Studio share an origin, " +
                "so the server only accepts API calls that come from the Studio.",
            })
          );
          return;
        }

        // GAP-SEC-04 Phase B: the canvas relay for a separate preview window.
        if (parsedUrl === "/__nova_preview/events" || parsedUrl === "/__nova_preview/send") {
          if (await this.handlePreviewRelay(req, res, parsedUrl))           return;
        }

        // GAP-SEC-04 Phase B: with the separate preview the preview runs on a
        // different origin, so a capability token is required for *reads* too
        // (defense in depth if an origin boundary is ever weakened).
        if (
          isApiRoute &&
          this.capabilityGating &&
          this.capabilityGateReads &&
          !recorderIngestion &&
          !pageImageUtility &&
          req.method !== "OPTIONS" &&
          this.maybeRespondCapability(req, res)
        ) {
          return;
        }

        // SSE endpoint
        if (parsedUrl === "/__nova_live") {
          res.writeHead(200, {
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
          });
          res.write("data: connected\n\n");
          this.sseClients.add(res);

          req.on("close", () => {
            this.sseClients.delete(res);
          });
          return;
        }

        // CORS Preflight for Studio API
        if (req.method === "OPTIONS" && parsedUrl.startsWith("/__nova_api/")) {
          res.writeHead(204, API_CORS_HEADERS);
          res.end();
          return;
        }

        // Visual Studio route
        if (parsedUrl === "/__nova_studio" || parsedUrl === "/studio") {
          const appName = this.manifest?.name || this.entryComponentName || "Nova App";
          const entryName = this.entryFilePath ? path.basename(this.entryFilePath) : "App.nv";
          const studioHtml = renderStudioHtml(appName, entryName);
          // F-31: the Studio page receives its capability token here, so a
          // same-origin fetch can prove it is the Studio itself.
          const gatedStudioHtml = this.injectCapabilityScript(studioHtml);
          res.writeHead(200, {
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "no-cache",
            // GAP-SEC-04: the Studio may not load anything from the network.
            "Content-Security-Policy": STUDIO_CSP,
            "X-Content-Type-Options": "nosniff",
            "Referrer-Policy": "same-origin",
            "X-Frame-Options": "SAMEORIGIN",
          });
          res.end(gatedStudioHtml);
          return;
        }

        // Studio API: Status & Memory Check
        if (parsedUrl === "/__nova_api/status" || parsedUrl === "/__nova_status") {
          if (typeof (global as any).gc === "function") {
            try { (global as any).gc(); } catch {}
          }
          const mem = process.memoryUsage();
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
          res.end(
            JSON.stringify({
              version: this.currentVersion,
              memory: {
                rss: mem.rss,
                heapUsed: mem.heapUsed,
                heapTotal: mem.heapTotal,
                external: mem.external,
                rssMB: (mem.rss / (1024 * 1024)).toFixed(2),
                targetMB: PERFORMANCE_LIMITS.devServerRssBudgetMb,
                underBudget: isDevServerRssUnderBudget(mem.rss),
              },
              analysis: this.analysisScheduler.stats(),
              pipeline: this.pipelineScheduler.stats(),
              media: this.getMediaEngineStats(),
              governor: this.memoryGovernor.snapshot,
              runtime: [...this.runtimeDiagnostics],
              diagnostics: this.latestDiagnostics,
              observability: this.getObservabilityStats(),
              analytics: this.getAnalyticsStats(),
              telemetry: { events: this.telemetryEntries.length, dropped: this.telemetryDropped },
              capability: this.getCapabilityStats(),
            })
          );
          return;
        }

        // Studio API: off-thread document analysis (GAP-RT-01 Phase B)
        if (parsedUrl === "/__nova_api/analyze" && req.method === "POST") {
          let body: any;
          try {
            body = await readJsonBody(req);
          } catch {
            res.writeHead(400, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
            res.end(JSON.stringify({ success: false, error: "Malformed JSON body" }));
            return;
          }
          const text = typeof body.text === "string" ? body.text : undefined;
          if (text === undefined || text.length > 2_000_000) {
            res.writeHead(text === undefined ? 400 : 413, {
              "Content-Type": "application/json; charset=utf-8",
              ...API_CORS_HEADERS,
            });
            res.end(
              JSON.stringify({
                success: false,
                error: text === undefined ? "'text' must be a string" : "Document too large for analysis",
              })
            );
            return;
          }
          try {
            const uri =
              typeof body.uri === "string" && body.uri.trim() !== "" ? body.uri : "App.nv";
            const result = await this.analyzeSource(text, {
              uri,
              version: typeof body.version === "number" ? body.version : undefined,
            });
            res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
            res.end(
              JSON.stringify({
                success: true,
                componentName: result.componentName ?? null,
                diagnostics: result.diagnostics,
                parseMs: Math.round(result.parseMs * 100) / 100,
                mode: this.analysisScheduler.mode,
              })
            );
          } catch (error) {
            res.writeHead(500, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
            res.end(
              JSON.stringify({
                success: false,
                error: error instanceof Error ? error.message : String(error),
              })
            );
          }
          return;
        }

        // Studio terminal (the VS Code-style bottom panel): run a shell
        // command inside the project directory. Dev tooling only,
        // capability-gated like the other mutating Studio surfaces, one
        // short-lived process per command; `cd` moves the session cwd.
        if (parsedUrl === "/__nova_api/terminal" && req.method === "POST") {
          if (this.maybeRespondCapability(req, res)) return;
          let body: Record<string, unknown> = {};
          try {
            body = await readJsonBody(req);
          } catch {
            body = {};
          }
          const command = typeof body.command === "string" ? body.command.trim().slice(0, 2000) : "";
          if (!command) {
            res.writeHead(400, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
            res.end(JSON.stringify({ success: false, error: "'command' must be a non-empty string" }));
            return;
          }
          let cwd = this.terminalCwd ?? this.projectDir ?? process.cwd();
          const cdMatch = /^cd\s*(.*)$/.exec(command);
          if (cdMatch) {
            const arg = cdMatch[1].trim() || cwd;
            const target = path.resolve(cwd, arg);
            try {
              const stat = fs.statSync(target);
              if (!stat.isDirectory()) {
                res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
                res.end(JSON.stringify({ success: false, output: target + ": not a directory\n", cwd }));
                return;
              }
              this.terminalCwd = target;
              res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
              res.end(JSON.stringify({ success: true, output: "", cwd: target }));
            } catch {
              res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
              res.end(JSON.stringify({ success: false, output: target + ": no such directory\n", cwd }));
            }
            return;
          }
          const isWin = process.platform === "win32";
          const child: ChildProcess = nodeSpawn(
            isWin ? "cmd.exe" : "/bin/sh",
            isWin ? ["/d", "/s", "/c", command] : ["-lc", command],
            { cwd, env: process.env, windowsHide: true },
          );
          let out = "";
          const killTimer = setTimeout(() => child.kill(), 120_000);
          child.stdout?.on("data", (chunk: unknown) => { out += String(chunk); });
          child.stderr?.on("data", (chunk: unknown) => { out += String(chunk); });
          child.on("error", (err: unknown) => {
            clearTimeout(killTimer);
            out += err instanceof Error ? err.message : String(err);
          });
          child.on("close", (code: unknown) => {
            clearTimeout(killTimer);
            res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
            res.end(
              JSON.stringify({
                success: code === 0,
                code: code ?? null,
                output: out.slice(-300_000),
                cwd: this.terminalCwd,
              }),
            );
          });
          return;
        }
        // Studio API: job/status information (GAP-RT-01 Phase C)
        if (parsedUrl === "/__nova_api/jobs" && req.method === "GET") {
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
          res.end(
            JSON.stringify({
              success: true,
              pipeline: this.pipelineScheduler.stats(),
              analysis: this.analysisScheduler.stats(),
            })
          );
          return;
        }

        // Studio API: lightweight observability metrics (F-66)
        if (parsedUrl === "/__nova_api/metrics" && req.method === "GET") {
          const mem = process.memoryUsage();
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
          res.end(
            JSON.stringify({
              version: this.currentVersion,
              observability: this.getObservabilityStats(),
              metrics: this.getMetricsSnapshot(),
              memory: {
                rssMB: (mem.rss / (1024 * 1024)).toFixed(2),
                targetMB: PERFORMANCE_LIMITS.devServerRssBudgetMb,
                underBudget: isDevServerRssUnderBudget(mem.rss),
              },
            })
          );
          return;
        }

        // Client telemetry ingestion (F-65): the preview runtime forwards its
        // event ring buffer here; the endpoint is bounded on batch size, body
        // size, per-event payload size and the total ring buffer.
        if (parsedUrl === "/__nova_api/telemetry" && req.method === "POST") {
          let body: any;
          try {
            body = await readTelemetryBody(req);
          } catch (err) {
            const status = (err as { statusCode?: number })?.statusCode === 413 ? 413 : 400;
            this.recordServerError(err);
            res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
            res.end(JSON.stringify({ success: false, error: "Malformed or oversized telemetry body" }));
            return;
          }
          if (!Array.isArray(body?.events)) {
            res.writeHead(400, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
            res.end(JSON.stringify({ success: false, error: "'events' must be an array" }));
            return;
          }
          if (body.events.length > MAX_TELEMETRY_BATCH) {
            res.writeHead(413, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
            res.end(JSON.stringify({ success: false, error: "Too many telemetry events (max 50 per batch)" }));
            return;
          }
          let rejected = 0;
          const valid: any[] = [];
          for (const entry of body.events) {
            if (isValidTelemetryEvent(entry)) valid.push(entry);
            else rejected++;
          }
          if (rejected > 0) {
            this.telemetryDropped += rejected;
            res.writeHead(400, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
            res.end(JSON.stringify({ success: false, error: "Rejected telemetry events (unknown name or oversized data)", accepted: valid.length, rejected }));
            return;
          }
          for (const entry of valid) {
            this.telemetryEntries.push({
              name: entry.name,
              at: typeof entry.at === "number" ? entry.at : Date.now(),
              data: entry.data ?? {},
              seq: this.telemetryEntries.length + 1,
            });
            while (this.telemetryEntries.length > MAX_TELEMETRY_EVENTS) this.telemetryEntries.shift();
          }
          this.apiOpsServed++;
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
          res.end(JSON.stringify({ success: true, accepted: valid.length, rejected: 0 }));
          return;
        }

        // Client telemetry inspection (F-65)
        if (parsedUrl === "/__nova_api/telemetry" && req.method === "GET") {
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
          res.end(
            JSON.stringify({
              events: [...this.telemetryEntries],
              dropped: this.telemetryDropped,
            })
          );
          return;
        }

        // F-67 v1: replay ingestion. A recorded session uploads its stream in
        // batches; every stored string is redacted like analytics before the
        // session lands in the bounded ring buffer.
        if (parsedUrl === "/__nova_api/replay" && req.method === "POST") {
          let body: any;
          try {
            body = await readReplayBody(req);
          } catch (err) {
            const status = (err as { statusCode?: number })?.statusCode === 413 ? 413 : 400;
            this.recordServerError(err);
            res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
            res.end(JSON.stringify({ success: false, error: "Malformed or oversized replay body" }));
            return;
          }
          const sessionId = typeof body?.session?.id === "string" ? body.session.id.slice(0, 64) : "";
          if (!sessionId || !/^[\w-]+$/.test(sessionId)) {
            res.writeHead(400, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
            res.end(JSON.stringify({ success: false, error: "'session.id' is required (word characters only)" }));
            return;
          }
          if (!Array.isArray(body?.events)) {
            res.writeHead(400, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
            res.end(JSON.stringify({ success: false, error: "'events' must be an array" }));
            return;
          }
          if (body.events.length > MAX_REPLAY_BATCH) {
            res.writeHead(413, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
            res.end(JSON.stringify({ success: false, error: "Too many replay events (max 50 per batch)" }));
            return;
          }
          let session = this.replaySessions.find((candidate) => candidate.id === sessionId);
          if (!session) {
            session = {
              id: sessionId,
              startedAt: typeof body.session.startedAt === "number" ? body.session.startedAt : Date.now(),
              endedAt: body.session.end === true ? Date.now() : undefined,
              events: [],
              dropped: 0,
              redacted: 0,
            };
            this.replaySessions.push(session);
            while (this.replaySessions.length > MAX_REPLAY_SESSIONS) this.replaySessions.shift();
          }
          const validated: ReplayEvent[] = [];
          let rejected = 0;
          let pendingRedacted = 0;
          for (const raw of body.events as any[]) {
            if (!isValidReplayEvent(raw)) {
              rejected++;
              continue;
            }
            const data = raw.data === undefined || raw.data === null ? undefined : redactPiiDeep(raw.data);
            pendingRedacted += raw.data === undefined ? 0 : countRedactedStrings(raw.data);
            const href = typeof raw.href === "string" ? redactPiiString(raw.href).slice(0, 256) : undefined;
            validated.push({
              name: String(raw.name),
              at: typeof raw.at === "number" ? raw.at : Date.now(),
              href,
              data,
            });
          }
          const room = Math.max(0, MAX_REPLAY_EVENTS_PER_SESSION - session.events.length);
          const kept = validated.slice(0, room);
          const overflow = validated.length - kept.length;
          session.events.push(...kept);
          session.dropped += overflow + rejected;
          session.redacted += pendingRedacted;
          this.replayRedacted += pendingRedacted;
          this.replayDropped += rejected;
          if (overflow > 0) this.replayDropped += overflow;
          const routesSeen = new Set(session.routes ?? []);
          for (const event of kept) {
            if (event.href) routesSeen.add(event.href.slice(0, 128));
          }
          session.routes = [...routesSeen].slice(0, 16);
          if (body.session.end === true) session.endedAt = Date.now();
          if (rejected > 0 || overflow > 0) this.apiOpsServed += 1;
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
          res.end(
            JSON.stringify({ success: true, accepted: kept.length, rejected: rejected + overflow })
          );
          return;
        }

        // F-67 v1: replay inspection - the session list, or one full stream.
        if (parsedUrl === "/__nova_api/replay" && req.method === "GET") {
          const stats = this.getReplayStats();
          // `parsedUrl` drops the query string, so read the id from `req.url`.
          const id = new URL(req.url ?? "/", "http://localhost").searchParams.get("id");
          const full = id ? this.getReplaySession(id) ?? null : null;
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
          res.end(
            JSON.stringify({
              stats,
              full,
              consentPolicy: "no-event-is-recorded-before-consent",
            })
          );
          return;
        }

        // Analytics ingestion (F-35): only events from sessions whose visitor
        // granted consent reach this endpoint; every stored string is redacted
        // again here, so what lands in the buffer is reportable data.
        if (parsedUrl === "/__nova_api/analytics" && req.method === "POST") {
          let body: any;
          try {
            body = await readAnalyticsBody(req);
          } catch (err) {
            const status = (err as { statusCode?: number })?.statusCode === 413 ? 413 : 400;
            this.recordServerError(err);
            res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
            res.end(JSON.stringify({ success: false, error: "Malformed or oversized analytics body" }));
            return;
          }
          if (!Array.isArray(body?.events)) {
            res.writeHead(400, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
            res.end(JSON.stringify({ success: false, error: "'events' must be an array" }));
            return;
          }
          if (body.events.length > MAX_ANALYTICS_BATCH) {
            res.writeHead(413, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
            res.end(JSON.stringify({ success: false, error: "Too many analytics events (max 50 per batch)" }));
            return;
          }
          const valid: AnalyticsEvent[] = [];
          let rejected = 0;
          let pendingRedacted = 0;
          for (const raw of body.events as any[]) {
            if (raw && typeof raw === "object" && ANALYTICS_EVENT_ALLOWLIST.includes(raw.name)) {
              if (!isValidAnalyticsEvent(raw)) {
                rejected++;
                continue;
              }
              const redactedData = raw.data === undefined || raw.data === null ? undefined : redactPiiDeep(raw.data);
              pendingRedacted += countRedactedStrings(raw.data);
              const route =
                typeof raw.route === "string" ? redactPiiString(raw.route).slice(0, 512) : undefined;
              valid.push({
                name: String(raw.name),
                at: typeof raw.at === "number" ? raw.at : Date.now(),
                route,
                data: redactedData,
                seq: this.analyticsEntries.length + 1,
              });
            } else {
              rejected++;
            }
          }
          if (rejected > 0) {
            this.analyticsDropped += rejected;
            res.writeHead(400, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
            res.end(
              JSON.stringify({ success: false, error: "Rejected analytics events (unknown name or oversized data)", accepted: valid.length, rejected })
            );
            return;
          }
          this.analyticsRedacted += pendingRedacted;
          for (const entry of valid) {
            const stored = clampAnalyticsEntry(entry);
            this.analyticsEntries.push(stored);
            while (this.analyticsEntries.length > MAX_ANALYTICS_EVENTS) this.analyticsEntries.shift();
            if (stored.name === "nova-pageview") {
              const route = stored.route ?? "/";
              this.pageviewTotals.set(route, (this.pageviewTotals.get(route) ?? 0) + 1);
            }
          }
          this.apiOpsServed++;
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
          res.end(JSON.stringify({ success: true, accepted: valid.length, rejected: 0 }));
          return;
        }

        // Analytics inspection (F-35): the ring buffer plus per-route totals.
        if (parsedUrl === "/__nova_api/analytics" && req.method === "GET") {
          const pageviews: Record<string, number> = {};
          for (const [route, count] of this.pageviewTotals) pageviews[route] = count;
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
          res.end(
            JSON.stringify({
              events: [...this.analyticsEntries],
              pageviews,
              dropped: this.analyticsDropped,
              redacted: this.analyticsRedacted,
              consentPolicy: "no-event-is-stored-before-consent",
            })
          );
          return;
        }

        // Studio API: Project & Document Inspection
        if (parsedUrl === "/__nova_api/project") {
          if (!this.currentDocument) {
            this.loadActiveDocument();
          }

          // Scan project directory for available .nv components
          const customComponents: string[] = [];
          if (this.projectDir && fs.existsSync(this.projectDir)) {
            try {
              const files = listNovaFilesCached(this.projectDir);
              for (const f of files) {
                const baseName = path.basename(f, ".nv");
                if (/^[A-Z][a-zA-Z0-9_]*$/.test(baseName) && baseName !== this.entryComponentName) {
                  if (!customComponents.includes(baseName)) {
                    customComponents.push(baseName);
                  }
                }
              }
            } catch {}
          }

          const mem = process.memoryUsage();
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
          res.end(
            JSON.stringify({
              success: true,
              appName: this.manifest?.name || this.entryComponentName || "Nova App",
              entryFile: this.entryFilePath ? path.basename(this.entryFilePath) : "",
              entryComponentName: this.entryComponentName,
              customComponents: customComponents.sort(),
              props: this.entryComponentProps || [],
              state: this.entryComponentState || [],
              document: this.currentDocument ? this.currentDocument.toJSON() : null,
              canUndo: this.currentDocument ? this.currentDocument.canUndo : false,
              canRedo: this.currentDocument ? this.currentDocument.canRedo : false,
              theme: this.manifest?.settings?.theme || "dark",
              themePreset: this.manifest?.settings?.themePreset,
              themeTokens: this.manifest?.settings?.themeTokens || {},
              fonts: this.manifest?.settings?.fonts || [],
              memory: {
                rss: mem.rss,
                rssMB: (mem.rss / (1024 * 1024)).toFixed(2),
                targetMB: PERFORMANCE_LIMITS.devServerRssBudgetMb,
                underBudget: isDevServerRssUnderBudget(mem.rss),
              },
              diagnostics: this.latestDiagnostics,
            })
          );
          return;
        }

        // Studio API: the component library (the draggable page sections)
        if (parsedUrl === "/__nova_api/snippets" && req.method === "GET") {
          const snippets = Object.entries(STUDIO_COMPONENT_LIBRARY).map(([name, source]) => ({
            name,
            category: libraryCategoryOf(name, source),
            bytes: source.length,
          }));
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
          res.end(JSON.stringify({ success: true, snippets }));
          return;
        }
        if (parsedUrl === "/__nova_api/snippet" && req.method === "POST") {
          try {
            const body = (await readJsonBody(req)) as any;
            const name = typeof body?.name === "string" ? body.name : "";
            const source = STUDIO_COMPONENT_LIBRARY[name];
            if (!source) {
              res.writeHead(404, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
              res.end(JSON.stringify({ success: false, error: "Unknown library snippet" }));
              return;
            }
            // Parse through the bare auto-entry and hand back a ready node
            // tree with fresh, collision-free ids.
            const parsed = new Parser(new Tokenizer(source).tokenize(), "library.nv").parse();
            if (!parsed.root || parsed.diagnostics.some((d) => d.severity === "error")) {
              res.writeHead(500, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
              res.end(JSON.stringify({ success: false, error: "Snippet is malformed (library bug)" }));
              return;
            }
            const node = STUDIO_DUPLICATE_ID_REGENERATOR(parsed.root);
            res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
            res.end(JSON.stringify({ success: true, name, node }));
          } catch {
            res.writeHead(400, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
            res.end(JSON.stringify({ success: false, error: "Malformed JSON body" }));
          }
          return;
        }

        // Studio API: Document Operations (Visual Edits)
        if (parsedUrl === "/__nova_api/operation" && req.method === "POST") {
          if (this.maybeRespondCapability(req, res)) return;
          try {
            const rawOp = (await readJsonBody(req)) as any;
            this.apiOpsServed++;
            if (!this.currentDocument) {
              this.loadActiveDocument();
            }
            if (!this.currentDocument) {
              res.writeHead(400, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
              res.end(JSON.stringify({ success: false, error: "No active document loaded" }));
              return;
            }

            let op: DocumentOperation;
            const opId = rawOp.id || `op-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
            const ts = rawOp.timestamp || Date.now();

            if (rawOp.type === "set-property" || rawOp.type === "set_attribute") {
              op = {
                id: opId,
                type: "set-property",
                targetId: rawOp.targetId,
                key: rawOp.key,
                value: rawOp.value,
                timestamp: ts,
              };
            } else if (rawOp.type === "set-style" || rawOp.type === "set_style") {
              op = {
                id: opId,
                type: "set-style",
                targetId: rawOp.targetId,
                property: rawOp.property,
                value: rawOp.value,
                timestamp: ts,
              };
            } else if (rawOp.type === "insert-node" || rawOp.type === "insert_child") {
              const incomingNode = rawOp.node || rawOp.child || {};
              // Ensure incoming node has required properties
              if (!incomingNode.tag && incomingNode.type) {
                incomingNode.tag = incomingNode.type;
              }
              if (!incomingNode.id || typeof incomingNode.id !== "string" || !incomingNode.id.trim()) {
                incomingNode.id = `node-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
              }
              if (!incomingNode.attributes) incomingNode.attributes = {};
              if (!incomingNode.styles) incomingNode.styles = {};
              if (!incomingNode.children) incomingNode.children = [];
              const targetParentId = rawOp.parentId || rawOp.targetId;
              const targetParentNode = targetParentId ? this.currentDocument.getNode(targetParentId) : undefined;
              const defaultIndex = targetParentNode && Array.isArray(targetParentNode.children) ? targetParentNode.children.length : 0;
              op = {
                id: opId,
                type: "insert-node",
                targetId: targetParentId,
                node: incomingNode,
                index: typeof rawOp.index === "number" ? rawOp.index : defaultIndex,
                timestamp: ts,
              };
            } else if (rawOp.type === "remove-node" || rawOp.type === "remove_child") {
              op = {
                id: opId,
                type: "remove-node",
                targetId: rawOp.targetId,
                timestamp: ts,
              };
            } else if (rawOp.type === "move-node" || rawOp.type === "move_node") {
              op = {
                id: opId,
                type: "move-node",
                targetId: rawOp.targetId || rawOp.id || rawOp.nodeId,
                newParentId: rawOp.newParentId || rawOp.parentId,
                newIndex: Number(rawOp.newIndex ?? rawOp.index ?? 0),
                timestamp: ts,
              };
            } else {
              op = rawOp as DocumentOperation;
            }

            // Ensure insert-node always has a valid node ID
            if (op.type === "insert-node" && op.node) {
              if (!op.node.id || typeof op.node.id !== "string" || !op.node.id.trim()) {
                op.node.id = `node-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
              }
              if (!op.node.attributes) op.node.attributes = {};
              if (!op.node.styles) op.node.styles = {};
              if (!op.node.children) op.node.children = [];
            }

            const txResult = this.currentDocument.applyOperation(op);
            if (!txResult.success) {
              // The operation could not be mapped onto the current document
              // (the target node no longer exists) — SYNC-4004.
              res.writeHead(400, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
              res.end(
                JSON.stringify({
                  success: false,
                  error: txResult.error,
                  diagnostics: [
                    this.makeSyncDiagnostic(
                      DiagnosticCodes.SYNC_MISSING_MAP,
                      fileNameOfOperation(op),
                      `The visual edit could not be mapped onto the current source: ${txResult.error}`
                    ),
                  ],
                })
              );
              return;
            }

            if (this.entryFilePath) {
              const newSource = printNovaComponent(
                this.entryComponentName,
                this.currentDocument.root,
                this.entryComponentProps,
                this.entryComponentState
              );
              this.persistProjectFile(this.entryFilePath, newSource);
              this.lastInternalContent = newSource;
              this.lastInternalWriteTime = Date.now();
            }
            this.notifyUpdate(true);
            const mem = process.memoryUsage();
            res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
            res.end(
              JSON.stringify({
                success: true,
                document: this.currentDocument.toJSON(),
                canUndo: this.currentDocument.canUndo,
                canRedo: this.currentDocument.canRedo,
                memory: {
                  rssMB: (mem.rss / (1024 * 1024)).toFixed(2),
                  underBudget: isDevServerRssUnderBudget(mem.rss),
                },
              })
            );
          } catch (err: any) {
            res.writeHead(400, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
            res.end(JSON.stringify({ success: false, error: err?.message || String(err) }));
          }
          return;
        }

        // Studio API: Undo
        if (parsedUrl === "/__nova_api/undo" && req.method === "POST") {
          if (this.maybeRespondCapability(req, res)) return;
          try {
            if (!this.currentDocument) {
              this.loadActiveDocument();
            }
            if (!this.currentDocument) {
              res.writeHead(400, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
              res.end(JSON.stringify({ success: false, error: "No active document" }));
              return;
            }
            const undone = this.currentDocument.undo();
            if (undone && this.entryFilePath) {
              const newSource = printNovaComponent(
                this.entryComponentName,
                this.currentDocument.root,
                this.entryComponentProps,
                this.entryComponentState
              );
              this.persistProjectFile(this.entryFilePath, newSource);
              this.lastInternalContent = newSource;
              this.lastInternalWriteTime = Date.now();
              this.notifyUpdate(true);
            }
            const mem = process.memoryUsage();
            res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
            res.end(
              JSON.stringify({
                success: true,
                undone,
                document: this.currentDocument.toJSON(),
                canUndo: this.currentDocument.canUndo,
                canRedo: this.currentDocument.canRedo,
                memory: {
                  rssMB: (mem.rss / (1024 * 1024)).toFixed(2),
                  underBudget: isDevServerRssUnderBudget(mem.rss),
                },
              })
            );
          } catch (err: any) {
            res.writeHead(400, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
            res.end(JSON.stringify({ success: false, error: err?.message || String(err) }));
          }
          return;
        }

        // Studio API: Redo
        if (parsedUrl === "/__nova_api/redo" && req.method === "POST") {
          if (this.maybeRespondCapability(req, res)) return;
          try {
            if (!this.currentDocument) {
              this.loadActiveDocument();
            }
            if (!this.currentDocument) {
              res.writeHead(400, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
              res.end(JSON.stringify({ success: false, error: "No active document" }));
              return;
            }
            const redone = this.currentDocument.redo();
            if (redone && this.entryFilePath) {
              const newSource = printNovaComponent(
                this.entryComponentName,
                this.currentDocument.root,
                this.entryComponentProps,
                this.entryComponentState
              );
              this.persistProjectFile(this.entryFilePath, newSource);
              this.lastInternalContent = newSource;
              this.lastInternalWriteTime = Date.now();
              this.notifyUpdate(true);
            }
            const mem = process.memoryUsage();
            res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
            res.end(
              JSON.stringify({
                success: true,
                redone,
                document: this.currentDocument.toJSON(),
                canUndo: this.currentDocument.canUndo,
                canRedo: this.currentDocument.canRedo,
                memory: {
                  rssMB: (mem.rss / (1024 * 1024)).toFixed(2),
                  underBudget: isDevServerRssUnderBudget(mem.rss),
                },
              })
            );
          } catch (err: any) {
            res.writeHead(400, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
            res.end(JSON.stringify({ success: false, error: err?.message || String(err) }));
          }
          return;
        }

        // Studio API: Update Theme & Token Settings (with Liquid Animation)
        if (parsedUrl === "/__nova_api/theme" && req.method === "POST") {
          if (this.maybeRespondCapability(req, res)) return;
          try {
            const body = (await readJsonBody(req)) as any;
            if (this.projectDir && fs.existsSync(this.projectDir)) {
              const manifestPath = path.join(this.projectDir, "nova.project.json");
              if (fs.existsSync(manifestPath)) {
                const rawManifest = JSON.parse(fs.readFileSync(manifestPath, "utf-8"));
                rawManifest.settings = rawManifest.settings || {};
                if (body.theme !== undefined) {
                  rawManifest.settings.theme = body.theme;
                }
                if (body.themePreset !== undefined) {
                  if (body.themePreset === null || body.themePreset === "") {
                    delete rawManifest.settings.themePreset;
                  } else {
                    rawManifest.settings.themePreset = body.themePreset;
                  }
                }
                if (body.themeTokens !== undefined) {
                  rawManifest.settings.themeTokens = body.themeTokens;
                }
                // The self-hosted fonts: the design panel changes them.
                if (body.fonts !== undefined) {
                  rawManifest.settings.fonts = body.fonts;
                }
                this.persistProjectFile(manifestPath, JSON.stringify(rawManifest, null, 2));
                this.manifest = rawManifest;
                ProjectPipeline.invalidateProject();
                this.notifyUpdate(manifestPath, true);
              }
            }

            const mem = process.memoryUsage();
            res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
            res.end(
              JSON.stringify({
                success: true,
                theme: this.manifest?.settings?.theme || "dark",
                themePreset: this.manifest?.settings?.themePreset,
                themeTokens: this.manifest?.settings?.themeTokens || {},
                fonts: this.manifest?.settings?.fonts || [],
                memory: {
                  rssMB: (mem.rss / (1024 * 1024)).toFixed(2),
                  underBudget: isDevServerRssUnderBudget(mem.rss),
                },
              })
            );
          } catch (err: any) {
            res.writeHead(400, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
            res.end(JSON.stringify({ success: false, error: err?.message || String(err) }));
          }
          return;
        }

        // Studio API: Motion document (GET/POST) — GAP-MOT-02 / GAP-MOT-01
        if (parsedUrl === "/__nova_api/motion" && req.method === "GET") {
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
          res.end(
            JSON.stringify({
              success: true,
              motion: this.projectMotion || { animations: [] },
            })
          );
          return;
        }

        if (parsedUrl === "/__nova_api/motion" && req.method === "POST") {
          if (this.maybeRespondCapability(req, res)) return;
          const body = (await readJsonBody(req)) as any;
          try {
            const validation = validateMotion(body?.motion, "nova.project.json");
            if (!validation.valid) {
              res.writeHead(400, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
              res.end(
                JSON.stringify({
                  success: false,
                  error: "Invalid motion document.",
                  diagnostics: validation.diagnostics,
                })
              );
              return;
            }

            if (this.projectDir && fs.existsSync(this.projectDir)) {
              const manifestPath = path.join(this.projectDir, "nova.project.json");
              if (fs.existsSync(manifestPath)) {
                const rawManifest = JSON.parse(fs.readFileSync(manifestPath, "utf-8"));
                rawManifest.motion = validation.motion;
                this.persistProjectFile(manifestPath, JSON.stringify(rawManifest, null, 2));
                this.manifest = rawManifest;
                this.projectMotion = validation.motion;
                ProjectPipeline.invalidateProject();
                this.notifyUpdate(manifestPath, true);
              }
            } else {
              this.projectMotion = validation.motion;
            }

            res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
            res.end(
              JSON.stringify({
                success: true,
                motion: this.projectMotion,
                diagnostics: validation.diagnostics,
              })
            );
          } catch (err: any) {
            res.writeHead(400, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
            res.end(JSON.stringify({ success: false, error: err?.message || String(err) }));
          }
          return;
        }

        // Studio API: Get Source Code for In-Studio Editor
        if (parsedUrl === "/__nova_api/source" && req.method === "GET") {
          try {
            const urlObj = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);
            const requestedComp = urlObj.searchParams.get("component");
            let targetFile = this.entryFilePath;

            if (requestedComp && this.projectDir) {
              const cleanName = path.basename(requestedComp).replace(/\.nv$/i, "");
              if (/^[A-Za-z0-9_]+$/.test(cleanName)) {
                const cand1 = path.join(this.projectDir, `${cleanName}.nv`);
                const cand2 = path.join(this.projectDir, "src", `${cleanName}.nv`);
                if (fs.existsSync(cand1)) targetFile = cand1;
                else if (fs.existsSync(cand2)) targetFile = cand2;
              }
            }

            if (!targetFile || !fs.existsSync(targetFile)) {
              res.writeHead(404, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
              res.end(JSON.stringify({ success: false, error: "Source file not found." }));
              return;
            }

            const source = fs.readFileSync(targetFile, "utf-8");
            const hash = computeTextHash(source);
            this.recordSourceSession(targetFile, source);
            res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
            res.end(
              JSON.stringify({
                success: true,
                source,
                fileName: path.basename(targetFile),
                componentName: path.basename(targetFile, ".nv"),
                hash,
                version: this.currentVersion,
              })
            );
          } catch (err: any) {
            res.writeHead(500, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
            res.end(JSON.stringify({ success: false, error: err?.message || String(err) }));
          }
          return;
        }

        // Studio API: Apply/Save Source Code from In-Studio Editor
        if (parsedUrl === "/__nova_api/source" && req.method === "POST") {
          if (this.maybeRespondCapability(req, res)) return;
          try {
            const body = (await readJsonBody(req)) as any;
            const source = typeof body.source === "string" ? body.source : "";
            let targetFile: string | undefined;

            if (body.component && this.projectDir) {
              const cleanName = path.basename(body.component).replace(/\.nv$/i, "");
              if (/^[A-Za-z0-9_]+$/.test(cleanName)) {
                const cand1 = path.join(this.projectDir, `${cleanName}.nv`);
                const cand2 = path.join(this.projectDir, "src", `${cleanName}.nv`);
                if (fs.existsSync(cand1)) targetFile = cand1;
                else if (fs.existsSync(cand2)) targetFile = cand2;
              }
              // Never silently overwrite the entry file when the requested component is missing.
              if (!targetFile) {
                res.writeHead(404, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
                res.end(JSON.stringify({ success: false, error: `Component '${body.component}' not found.` }));
                return;
              }
            } else {
              targetFile = this.entryFilePath;
            }

            if (!targetFile) {
              res.writeHead(400, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
              res.end(JSON.stringify({ success: false, error: "No target file configured." }));
              return;
            }

            const fileName = path.basename(targetFile);
            const componentName = path.basename(targetFile, ".nv");
            const currentDisk = fs.existsSync(targetFile) ? fs.readFileSync(targetFile, "utf-8") : undefined;
            const session = this.sourceSessions.get(targetFile);
            const resolution = typeof body.resolution === "string" ? body.resolution : undefined;

            // Decide what (if anything) to write, guarding against silent clobbering.
            let toWrite: string;
            if (resolution !== undefined) {
              if (resolution === "mine" || resolution === "merged") {
                toWrite = source;
              } else if (resolution === "theirs") {
                if (currentDisk === undefined) {
                  res.writeHead(404, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
                  res.end(JSON.stringify({ success: false, error: "Cannot take the disk version: the file no longer exists." }));
                  return;
                }
                toWrite = currentDisk;
              } else {
                res.writeHead(400, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
                res.end(JSON.stringify({ success: false, error: `Unknown resolution '${resolution}'. Expected 'mine', 'theirs' or 'merged'.` }));
                return;
              }
            } else if (session === undefined || currentDisk === undefined) {
              // No common ancestor (or file missing) → legacy last-write-wins.
              toWrite = source;
            } else if (currentDisk === session.base) {
              // No external change since the editor loaded the file.
              toWrite = source;
            } else if (source === currentDisk) {
              // Editor buffer and disk already agree — nothing to write.
              const hash = computeTextHash(currentDisk);
              res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
              res.end(
                JSON.stringify({
                  success: true, synced: true, source: currentDisk, hash,
                  fileName, componentName, version: this.currentVersion, diagnostics: [],
                })
              );
              return;
            } else if (classifyEdit(session.base, source, currentDisk) === "incoming-changes") {
              // Local buffer untouched, disk moved forward — adopt the disk version.
              this.recordSourceSession(targetFile, currentDisk);
              const hash = computeTextHash(currentDisk);
              res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
              res.end(
                JSON.stringify({
                  success: true, adopted: true, source: currentDisk, hash,
                  fileName, componentName, version: this.currentVersion,
                  // The file changed on disk while the editor was open (SYNC-4002).
                  diagnostics: [this.makeSyncDiagnostic(DiagnosticCodes.SYNC_EXTERNAL_CHANGE, fileName, "The file changed on disk; the disk version was adopted.")],
                })
              );
              return;
            } else {
              // Both sides changed since the common ancestor — surface a conflict.
              const status = classifyEdit(session.base, source, currentDisk);
              const merge = threeWayMerge(session.base, source, currentDisk);
              res.writeHead(409, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
              res.end(
                JSON.stringify({
                  success: false,
                  conflict: true,
                  status,
                  fileName,
                  componentName,
                  base: session.base,
                  ours: source,
                  theirs: currentDisk,
                  merge: { clean: merge.clean, text: merge.text, conflicts: merge.conflicts },
                  // Both sides changed: the edit could not be applied (SYNC-4003).
                  diagnostics: [this.makeSyncDiagnostic(DiagnosticCodes.SYNC_CONFLICT, fileName, "The editor and the file on disk both changed; resolve the conflict to continue.")],
                })
              );
              return;
            }

            // In-memory syntax verification before filesystem write
            const tokenizer = new Tokenizer(toWrite);
            const tokens = tokenizer.tokenize();
            const parser = new Parser(tokens, targetFile, 1, this.currentVersion);
            const parseResult = parser.parse();

            const blockingErrors = parseResult.diagnostics.filter((d) => d.severity === "error");
            if (blockingErrors.length > 0) {
              res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
              res.end(
                JSON.stringify({
                  success: false,
                  error: blockingErrors[0].message,
                  diagnostics: parseResult.diagnostics,
                })
              );
              return;
            }

            // Persist the validated source (skip the write when it is already on disk).
            if (currentDisk !== toWrite) {
              this.persistProjectFile(targetFile, toWrite);
            } else {
              this.recordSourceSession(targetFile, toWrite);
            }
            this.lastInternalContent = toWrite;
            this.lastInternalWriteTime = Date.now();

            if (targetFile === this.entryFilePath) {
              this.loadActiveDocument();
            }
            ProjectPipeline.invalidateProject();
            this.notifyUpdate(targetFile, true);

            const mem = process.memoryUsage();
            const writtenHash = computeTextHash(toWrite);
            res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
            res.end(
              JSON.stringify({
                success: true,
                source: toWrite,
                hash: writtenHash,
                fileName,
                componentName,
                document: this.currentDocument ? this.currentDocument.toJSON() : null,
                diagnostics: parseResult.diagnostics,
                version: ++this.currentVersion,
                memory: {
                  rssMB: (mem.rss / (1024 * 1024)).toFixed(2),
                  underBudget: isDevServerRssUnderBudget(mem.rss),
                },
              })
            );
          } catch (err: any) {
            res.writeHead(400, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
            res.end(JSON.stringify({ success: false, error: err?.message || String(err) }));
          }
          return;
        }

        // Studio API: Live Component State (Get & Mutate)
        if (parsedUrl === "/__nova_api/state" && req.method === "GET") {
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
          res.end(
            JSON.stringify({
              success: true,
              componentName: this.entryComponentName,
              state: this.entryComponentState || [],
              props: this.entryComponentProps || [],
            })
          );
          return;
        }

        if (parsedUrl === "/__nova_api/state" && req.method === "POST") {
          const body = (await readJsonBody(req)) as any;
          try {
            const { key, value, action } = body;
            if (!key || typeof key !== "string") {
              res.writeHead(400, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
              res.end(JSON.stringify({ success: false, error: "Missing or invalid 'key' parameter." }));
              return;
            }
            const stateEntry = Array.isArray(this.entryComponentState)
              ? this.entryComponentState.find((s: any) => s && s.name === key)
              : undefined;
            if (!stateEntry) {
              res.writeHead(404, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
              res.end(
                JSON.stringify({
                  success: false,
                  error: `No state entry '${key}' on component '${this.entryComponentName}'.`,
                })
              );
              return;
            }

            stateEntry.initialValue = value;

            if (!this.currentDocument) {
              this.loadActiveDocument();
            }
            if (this.currentDocument && this.entryFilePath) {
              const newSource = printNovaComponent(
                this.entryComponentName,
                this.currentDocument.root,
                this.entryComponentProps,
                this.entryComponentState
              );
              this.persistProjectFile(this.entryFilePath, newSource);
              this.lastInternalContent = newSource;
              this.lastInternalWriteTime = Date.now();
              this.notifyUpdate(true);
            }

            res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
            res.end(
              JSON.stringify({
                success: true,
                key,
                value,
                action: action || "api_mutation",
                state: this.entryComponentState,
              })
            );
          } catch (err: any) {
            res.writeHead(400, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
            res.end(JSON.stringify({ success: false, error: err?.message || String(err) }));
          }
          return;
        }

        // Studio API: Production Static Export & Asset Bundling
        if (parsedUrl === "/__nova_api/export" && req.method === "POST") {
          try {
            const body = (await readJsonBody(req)) as any;
            const targetDir = this.projectDir || process.cwd();
            const outDir = body.outDir || "dist";
            const minify = body.minify !== undefined ? Boolean(body.minify) : true;
            const optimizeAssets = body.optimizeAssets !== undefined ? Boolean(body.optimizeAssets) : true;

            const exportResult = await ProjectPipeline.exportAsync(targetDir, outDir, {
              minify,
              optimizeAssets,
            });

            const mem = process.memoryUsage();
            res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
            res.end(
              JSON.stringify({
                success: exportResult.success,
                outDir,
                diagnostics: exportResult.diagnostics,
                memory: {
                  rssMB: (mem.rss / (1024 * 1024)).toFixed(2),
                  underBudget: isDevServerRssUnderBudget(mem.rss),
                },
              })
            );
          } catch (err: any) {
            res.writeHead(400, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
            res.end(JSON.stringify({ success: false, error: err?.message || String(err) }));
          }
          return;
        }

        // Studio API: Multi-Page Route Discovery & Creation
        if (parsedUrl === "/__nova_api/routes" && req.method === "GET") {
          try {
            const routes: Record<string, string> = {};
            const entryFile = this.entryFilePath ? path.basename(this.entryFilePath) : "App.nv";
            routes["/"] = entryFile;

            // Merge routes from manifest
            if (this.manifest?.routes && typeof this.manifest.routes === "object") {
              for (const [r, f] of Object.entries(this.manifest.routes)) {
                routes[r] = f;
              }
            }

            // Discover available pages in projectDir
            const availablePages: string[] = [];
            if (this.projectDir && fs.existsSync(this.projectDir)) {
              const allNova = listNovaFilesCached(this.projectDir);
              for (const nf of allNova) {
                const rel = path.relative(this.projectDir, nf).replace(/\\/g, "/");
                availablePages.push(rel);
              }
            }

            res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
            res.end(
              JSON.stringify({
                success: true,
                routes,
                availablePages: availablePages.sort(),
              })
            );
          } catch (err: any) {
            res.writeHead(500, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
            res.end(JSON.stringify({ success: false, error: err?.message || String(err) }));
          }
          return;
        }

        if (parsedUrl === "/__nova_api/routes" && req.method === "POST") {
          if (this.maybeRespondCapability(req, res)) return;
          try {
            const body = (await readJsonBody(req)) as any;
            const route = typeof body.route === "string" ? body.route.trim() : "";
            if (!route.startsWith("/")) {
              res.writeHead(400, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
              res.end(JSON.stringify({ success: false, error: "Route must start with '/'" }));
              return;
            }

            if (!this.projectDir) {
              res.writeHead(400, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
              res.end(JSON.stringify({ success: false, error: "No project directory loaded." }));
              return;
            }

            const cleanSegment = route.slice(1).replace(/[^a-zA-Z0-9_-]/g, "");
            const compName = body.componentName || ((cleanSegment ? cleanSegment.charAt(0).toUpperCase() + cleanSegment.slice(1) : "New") + "Page");
            const fileName = body.pageFile || (cleanSegment ? `${compName}.nv` : "NewPage.nv");
            const fullFilePath = path.join(this.projectDir, fileName);

            // Assert path inside project
            assertPathInside(this.projectDir, fullFilePath, "New page file");

            if (!fs.existsSync(fullFilePath)) {
              // Write boilerplate component
              const boilerplate = `component ${compName} {
  render {
    view(padding: 24, background: "#0f172a", color: "#f8fafc") {
      text(content: "Page: ${route}", color: "#38bdf8", font-size: 20)
      text(content: "Welcome to the ${compName} route.", color: "#94a3b8")
    }
  }
}
`;
              this.persistProjectFile(fullFilePath, boilerplate);
            }

            // Update nova.project.json manifest
            const manifestPath = path.join(this.projectDir, "nova.project.json");
            if (fs.existsSync(manifestPath)) {
              const rawManifest = JSON.parse(fs.readFileSync(manifestPath, "utf-8"));
              rawManifest.routes = rawManifest.routes || {};
              rawManifest.routes[route] = fileName;
              this.persistProjectFile(manifestPath, JSON.stringify(rawManifest, null, 2));
              this.manifest = rawManifest;
              ProjectPipeline.invalidateProject();
              this.notifyUpdate(manifestPath, true);
            }

            res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
            res.end(
              JSON.stringify({
                success: true,
                route,
                pageFile: fileName,
                componentName: compName,
                routes: this.manifest?.routes || { [route]: fileName },
              })
            );
          } catch (err: any) {
            res.writeHead(400, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
            res.end(JSON.stringify({ success: false, error: err?.message || String(err) }));
          }
          return;
        }

        // Studio API: the project file tree (the Explorer's data source).
        // A bounded recursive walk: source + config files only, generated
        // and dependency directories excluded.
        if (parsedUrl === "/__nova_api/files" && req.method === "GET") {
          try {
            if (!this.projectDir || !fs.existsSync(this.projectDir)) {
              res.writeHead(400, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
              res.end(JSON.stringify({ success: false, error: "No project directory available" }));
              return;
            }
            const SKIP_DIRS = new Set(["node_modules", ".nova", "dist", "target", ".git", ".agents"]);
            const SKIP_FILES = new Set(["nova.manifest.json"]);
            const INCLUDE_EXT = new Set([".nv", ".nova", ".json", ".toml", ".md", ".css", ".js", ".mjs", ".ts"]);
            const urlObj = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);
            const walk = (dir: string, rel: string): { path: string; name: string; dir: boolean }[] => {
              const out: { path: string; name: string; dir: boolean }[] = [];
              let entries: fs.Dirent[] = [];
              try {
                entries = fs.readdirSync(dir, { withFileTypes: true });
              } catch {
                return out;
              }
              const files: { path: string; name: string; dir: boolean }[] = [];
              for (const entry of entries) {
                if (entry.isDirectory()) {
                  if (SKIP_DIRS.has(entry.name)) continue;
                  out.push({ path: rel ? `${rel}/${entry.name}` : entry.name, name: entry.name, dir: true });
                  out.push(...walk(path.join(dir, entry.name), rel ? `${rel}/${entry.name}` : entry.name));
                } else if (entry.isFile()) {
                  if (SKIP_FILES.has(entry.name)) continue;
                  const dot = entry.name.lastIndexOf(".");
                  if (dot < 0 || !INCLUDE_EXT.has(entry.name.slice(dot).toLowerCase())) continue;
                  files.push({ path: rel ? `${rel}/${entry.name}` : entry.name, name: entry.name, dir: false });
                }
              }
              files.sort((a, b) => a.name.localeCompare(b.name));
              return [...out, ...files];
            };
            const files = walk(this.projectDir, "").slice(0, 2000);
            // A raw-file read for the Explorer: any listed file's content,
            // path-checked and size-capped (read-only; .nv files go through
            // the parse-verified source API instead).
            const rawPath = urlObj ? urlObj.searchParams.get("file") : null;
            if (rawPath) {
              const safeRel = rawPath.replace(/^\/+/, "");
              const resolved = path.resolve(this.projectDir, safeRel);
              if (!resolved.startsWith(path.resolve(this.projectDir) + path.sep)) {
                res.writeHead(403, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
                res.end(JSON.stringify({ success: false, error: "Path escapes the project directory." }));
                return;
              }
              if (!fs.existsSync(resolved) || fs.statSync(resolved).isDirectory()) {
                res.writeHead(404, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
                res.end(JSON.stringify({ success: false, error: "File not found." }));
                return;
              }
              const stat = fs.statSync(resolved);
              if (stat.size > 2 * 1024 * 1024) {
                res.writeHead(413, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
                res.end(JSON.stringify({ success: false, error: "File is larger than 2 MB." }));
                return;
              }
              res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
              res.end(JSON.stringify({ success: true, path: safeRel, content: fs.readFileSync(resolved, "utf-8") }));
              return;
            }
            res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
            res.end(JSON.stringify({ success: true, files, root: path.basename(this.projectDir) }));
          } catch (err: any) {
            res.writeHead(500, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
            res.end(JSON.stringify({ success: false, error: err?.message || String(err) }));
          }
          return;
        }

        // Studio API: file write ("Save As…", new scratch files). Only new
        // plain files are accepted — .nv sources must go through the
        // parse-verified source API.
        if (parsedUrl === "/__nova_api/files" && req.method === "POST") {
          if (this.maybeRespondCapability(req, res)) return;
          try {
            if (!this.projectDir || !fs.existsSync(this.projectDir)) {
              res.writeHead(400, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
              res.end(JSON.stringify({ success: false, error: "No project directory available" }));
              return;
            }
            const body = (await readJsonBody(req)) as any;
            const relPath = typeof body.path === "string" ? body.path.replace(/^\/+/, "").replace(/\\/g, "/").trim() : "";
            const content = typeof body.content === "string" ? body.content : "";
            if (!relPath || !relPath.includes(".")) {
              res.writeHead(400, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
              res.end(JSON.stringify({ success: false, error: "A file name with an extension is required." }));
              return;
            }
            if (/\.(nv|nova)$/i.test(relPath)) {
              res.writeHead(400, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
              res.end(JSON.stringify({ success: false, error: "Nova sources must be saved through the code editor (Apply Code)." }));
              return;
            }
            const INCLUDE_WRITE_EXT = new Set([".json", ".toml", ".md", ".css", ".js", ".mjs", ".ts", ".txt"]);
            const dot = relPath.lastIndexOf(".");
            if (dot < 0 || !INCLUDE_WRITE_EXT.has(relPath.slice(dot).toLowerCase())) {
              res.writeHead(400, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
              res.end(JSON.stringify({ success: false, error: "Unsupported file type." }));
              return;
            }
            const resolved = path.resolve(this.projectDir, relPath);
            if (!resolved.startsWith(path.resolve(this.projectDir) + path.sep)) {
              res.writeHead(403, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
              res.end(JSON.stringify({ success: false, error: "Path escapes the project directory." }));
              return;
            }
            if (fs.existsSync(resolved)) {
              res.writeHead(409, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
              res.end(JSON.stringify({ success: false, error: "File already exists." }));
              return;
            }
            if (content.length > 2 * 1024 * 1024) {
              res.writeHead(413, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
              res.end(JSON.stringify({ success: false, error: "File is larger than 2 MB." }));
              return;
            }
            fs.mkdirSync(path.dirname(resolved), { recursive: true });
            this.persistProjectFile(resolved, content);
            this.notifyUpdate(resolved, true);
            res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
            res.end(JSON.stringify({ success: true, path: relPath }));
          } catch (err: any) {
            res.writeHead(400, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
            res.end(JSON.stringify({ success: false, error: err?.message || String(err) }));
          }
          return;
        }

        // Studio API: asset index (AST-01)
        if (parsedUrl === "/__nova_api/assets" && req.method === "GET") {
          try {
            if (!this.projectDir || !fs.existsSync(this.projectDir)) {
              res.writeHead(400, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
              res.end(JSON.stringify({ success: false, error: "No project directory available" }));
              return;
            }
            // The scan hashes every asset, so it runs off the event loop and
            // the last index is served stale-while-revalidate (GAP-RT-01 Ph C).
            // A cheap directory stamp catches external changes (a dropped file)
            // even when no SSE watcher client is connected.
            this.noteAssetsDirMtime();
            const snapshot = await this.assetIndexScheduler.getIndex(this.projectDir);
            // A crashed background worker is reported (SYS-9901).
            const crashes = this.pipelineScheduler.stats().workerCrashes;
            if (crashes > this.reportedWorkerCrashes) {
              this.reportedWorkerCrashes = crashes;
              this.recordRuntimeDiagnostic(
                DiagnosticCodes.SYS_WORKER_CRASHED,
                `The build worker exited unexpectedly ${crashes} time(s); the build ran in-process instead.`
              );
            }
            const index = snapshot.index;
            const duplicates = [...findDuplicates(index as unknown as AssetIndex).values()].map(
              (group) => group.map((asset) => asset.path)
            );
            res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
            res.end(
              JSON.stringify({
                success: true,
                assetsDir: index.assetsDir,
                count: index.assets.length,
                unused: index.assets.filter((asset) => !asset.used).map((asset) => asset.path),
                duplicates,
                stale: snapshot.stale,
                refreshing: snapshot.refreshing,
                assets: index.assets.map((asset) => ({
                  path: asset.path,
                  kind: asset.kind,
                  size: asset.size,
                  hash: asset.hash,
                  used: asset.used,
                  referencedBy: asset.referencedBy,
                })),
              })
            );
          } catch (err: any) {
            res.writeHead(400, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
            res.end(JSON.stringify({ success: false, error: err?.message || String(err) }));
          }
          return;
        }

        // Studio API: asset watch (SSE) — AST-01 watch mode
        if (parsedUrl === "/__nova_api/assets/watch" && req.method === "GET") {
          if (!this.projectDir || !fs.existsSync(this.projectDir)) {
            res.writeHead(400, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
            res.end(JSON.stringify({ success: false, error: "No project directory available" }));
            return;
          }

          res.writeHead(200, {
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            ...API_CORS_HEADERS,
          });
          res.write(": connected\n\n");

          let watcher: ReturnType<typeof watchAssets> | null = null;
          let closed = false;

          const send = (data: unknown) => {
            if (closed) return;
            try {
              res.write(`data: ${JSON.stringify(data)}\n\n`);
            } catch {
              closed = true;
            }
          };

          // Send initial index
          try {
            const index = scanAssets(this.projectDir);
            const duplicates = [...findDuplicates(index).values()].map((group) => group.map((asset) => asset.path));
            send({
              type: "initial",
              assetsDir: index.assetsDir,
              count: index.assets.length,
              unused: findUnusedAssets(index).map((asset) => asset.path),
              duplicates,
              assets: index.assets.map((asset) => ({
                path: asset.path,
                kind: asset.kind,
                size: asset.size,
                hash: asset.hash,
                used: asset.used,
                referencedBy: asset.referencedBy,
              })),
            });
          } catch (err: any) {
            send({ type: "error", error: err?.message || String(err) });
          }

          // Start watching
          watcher = watchAssets(this.projectDir, {
            onChange: (index) => {
              if (closed || !this.projectDir) return;
              // External asset changes must not leave the stale-while-revalidate
              // index (served at /__nova_api/assets) frozen.
              this.assetIndexScheduler.invalidate(this.projectDir);
              const duplicates = [...findDuplicates(index).values()].map((group) => group.map((asset) => asset.path));
              send({
                type: "change",
                assetsDir: index.assetsDir,
                count: index.assets.length,
                unused: findUnusedAssets(index).map((asset) => asset.path),
                duplicates,
                assets: index.assets.map((asset) => ({
                  path: asset.path,
                  kind: asset.kind,
                  size: asset.size,
                  hash: asset.hash,
                  used: asset.used,
                  referencedBy: asset.referencedBy,
                })),
              });
            },
            onError: (err) => {
              if (closed) return;
              send({ type: "error", error: err?.message || String(err) });
            },
          });

          // Clean up on client disconnect
          req.on("close", () => {
            closed = true;
            if (watcher) watcher.close();
          });

          return;
        }

        // Studio API: plugin hot-reload (SSE) — the asset import/remove feed
        // the plugin ecosystem consumes ({type, pluginId, action, path}).
        if (parsedUrl === "/__nova_api/plugin/hot-reload" && req.method === "GET") {
          res.writeHead(200, {
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            ...API_CORS_HEADERS,
          });
          res.write(": connected\n\n");
          const unsubscribe = this.subscribePluginHotReload((event) => {
            try {
              res.write(`data: ${JSON.stringify({ type: "plugin-hot-reload", ...event })}\n\n`);
            } catch {
              res.end();
            }
          });
          req.on("close", () => unsubscribe());
          return;
        }

        // Studio API: import an asset (drag-drop / upload) — AST-01
        if (parsedUrl === "/__nova_api/assets/import" && req.method === "POST") {
          if (this.maybeRespondCapability(req, res)) return;
          try {
            const body = (await readJsonBody(req)) as any;
            if (!this.projectDir) {
              res.writeHead(400, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
              res.end(JSON.stringify({ success: false, error: "No project directory available" }));
              return;
            }
            const name = body && typeof body.name === "string" ? body.name : "";
            const dataBase64 = body && typeof body.dataBase64 === "string" ? body.dataBase64 : "";
            if (!name || !dataBase64) {
              res.writeHead(400, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
              res.end(JSON.stringify({ success: false, error: "name and dataBase64 are required" }));
              return;
            }
            const bytes = Buffer.from(dataBase64, "base64");
            if (bytes.byteLength === 0) {
              res.writeHead(400, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
              res.end(JSON.stringify({ success: false, error: "decoded payload is empty" }));
              return;
            }
            if (bytes.byteLength > MAX_ASSET_UPLOAD_BYTES) {
              res.writeHead(413, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
              res.end(JSON.stringify({ success: false, error: "asset exceeds the 64 MB upload limit" }));
              return;
            }
            const subdir = typeof body.subdir === "string" && body.subdir.length > 0 ? body.subdir : undefined;
            const stored = importAsset(this.projectDir, name, new Uint8Array(bytes), { subdir });
            // The asset index is now stale.
            this.assetIndexScheduler.invalidate(this.projectDir);
            res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
            res.end(
              JSON.stringify({
                success: true,
                created: stored.created,
                asset: { path: stored.path, hash: stored.hash, size: bytes.byteLength },
              })
            );
            this.broadcastAssetChanged("import", stored.path);
          } catch (err: any) {
            res.writeHead(400, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
            res.end(JSON.stringify({ success: false, error: err?.message || String(err) }));
          }
          return;
        }

        // Studio API: remove an asset — AST-01
        if (parsedUrl === "/__nova_api/assets/remove" && req.method === "POST") {
          if (this.maybeRespondCapability(req, res)) return;
          try {
            const body = (await readJsonBody(req)) as any;
            if (!this.projectDir) {
              res.writeHead(400, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
              res.end(JSON.stringify({ success: false, error: "No project directory available" }));
              return;
            }
            const assetPath = body && typeof body.path === "string" ? body.path : "";
            if (!assetPath) {
              res.writeHead(400, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
              res.end(JSON.stringify({ success: false, error: "path is required" }));
              return;
            }
            const result = removeAsset(this.projectDir, assetPath, { force: body.force === true });
            if (result.removed) {
              // The asset index is now stale.
              this.assetIndexScheduler.invalidate(this.projectDir);
            }
            if (!result.removed) {
              if (result.referencedBy.length > 0) {
                res.writeHead(409, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
                res.end(JSON.stringify({ success: false, error: "Asset is referenced", referencedBy: result.referencedBy }));
              } else {
                res.writeHead(404, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
                res.end(JSON.stringify({ success: false, error: "Asset not found" }));
              }
              return;
            }
            res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
            res.end(JSON.stringify({ success: true, removed: true }));
            this.broadcastAssetChanged("remove", assetPath);
          } catch (err: any) {
            res.writeHead(400, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
            res.end(JSON.stringify({ success: false, error: err?.message || String(err) }));
          }
          return;
        }

        // Studio API: list media files — MED-LIST (assets/media)
        if (parsedUrl === "/__nova_api/media" && req.method === "GET") {
          try {
            if (!this.projectDir || !fs.existsSync(this.projectDir)) {
              res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
              res.end(JSON.stringify({ success: true, media: [] }));
              return;
            }
            const mediaDir = path.join(this.projectDir, "assets", "media");
            const media: { name: string; size: number; kind: string }[] = [];
            if (fs.existsSync(mediaDir)) {
              for (const entry of fs.readdirSync(mediaDir, { withFileTypes: true })) {
                if (entry.isFile()) {
                  let size = 0;
                  try {
                    size = fs.statSync(path.join(mediaDir, entry.name)).size;
                  } catch {
                    size = 0;
                  }
                  media.push({ name: entry.name, size, kind: "media" });
                }
              }
            }
            res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
            res.end(JSON.stringify({ success: true, media }));
          } catch (err: any) {
            res.writeHead(400, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
            res.end(JSON.stringify({ success: false, error: err?.message || String(err) }));
          }
          return;
        }

        // Studio API: upload a base64 file into assets/media/ — MED-UPLOAD
        if (parsedUrl === "/__nova_api/media/upload" && req.method === "POST") {
          if (this.maybeRespondCapability(req, res)) return;
          try {
            const body = (await readJsonBody(req)) as any;
            if (!this.projectDir) {
              res.writeHead(400, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
              res.end(JSON.stringify({ success: false, error: "No project directory available" }));
              return;
            }
            const name = body && typeof body.name === "string" ? body.name : "";
            const dataBase64 = body && typeof body.dataBase64 === "string" ? body.dataBase64 : "";
            if (!name || !dataBase64) {
              res.writeHead(400, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
              res.end(JSON.stringify({ success: false, error: "name and dataBase64 are required" }));
              return;
            }
            const ext = name.includes(".") ? name.slice(name.lastIndexOf(".") + 1) : "bin";
            const safeName = name.replace(/[^a-zA-Z0-9_.-]/g, "-").replace(/^-+|-+$/g, "") || "media";
            const bytes = Buffer.from(dataBase64, "base64");
            const targetDir = path.join(this.projectDir, "assets", "media");
            fs.mkdirSync(targetDir, { recursive: true });
            const fileName = safeName.includes(".") ? safeName : `${safeName}.${ext}`;
            fs.writeFileSync(path.join(targetDir, fileName), bytes);
            res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
            res.end(JSON.stringify({ success: true, name: fileName, size: bytes.byteLength }));
          } catch (err: any) {
            res.writeHead(500, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
            res.end(JSON.stringify({ success: false, error: err?.message || String(err) }));
          }
          return;
        }

        // Studio API: package a video as an adaptive stream (MED-02)
        if (parsedUrl === "/__nova_api/media/adaptive" && req.method === "POST") {
          let mediaBody: any = undefined;
          try {
            mediaBody = (await readJsonBody(req)) as any;
            const body = mediaBody;
            if (!this.projectDir) {
              res.writeHead(400, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
              res.end(JSON.stringify({ success: false, error: "No project directory available" }));
              return;
            }
            if (!body || typeof body.sourcePath !== "string" || body.sourcePath.length === 0) {
              res.writeHead(400, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
              res.end(JSON.stringify({ success: false, error: "sourcePath is required" }));
              return;
            }
            const format = body.format === "dash" ? "dash" : "hls";
            let renditions: number[] | undefined;
            if (body.widths !== undefined) {
              if (!Array.isArray(body.widths)) {
                res.writeHead(400, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
                res.end(JSON.stringify({ success: false, error: "widths must be an array of numbers" }));
                return;
              }
              const widths = body.widths.map((w: unknown) => Number(w));
              if (!widths.every((w: number) => Number.isInteger(w) && w > 0)) {
                res.writeHead(400, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
                res.end(
                  JSON.stringify({ success: false, error: "widths must be an array of positive integers" })
                );
                return;
              }
              renditions = widths;
            }
            const segmentSeconds = body.segmentSeconds === undefined ? undefined : Number(body.segmentSeconds);
            if (segmentSeconds !== undefined && (!Number.isFinite(segmentSeconds) || segmentSeconds <= 0)) {
              res.writeHead(400, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
              res.end(
                JSON.stringify({ success: false, error: "segmentSeconds must be a positive number" })
              );
              return;
            }

            const stream = await generateVideoRenditions({
              projectDir: this.projectDir,
              sourcePath: body.sourcePath,
              format,
              engine: this.getMediaEngine(),
              renditions: renditions?.map((width) => ({ width })),
              segmentSeconds,
              name: typeof body.name === "string" && body.name.length > 0 ? body.name : undefined,
            });
            res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
            res.end(JSON.stringify({ success: true, stream }));
          } catch (err: any) {
            res.writeHead(400, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
            res.end(
              JSON.stringify({
                success: false,
                error: err?.message || String(err),
                diagnostics: [this.makeMediaDiagnostic(err, mediaBody?.sourcePath)],
              })
            );
          }
          return;
        }

        // Studio API: optimize an image (the responsive ladder + the LQIP).
        // This is the image counterpart of the video endpoints: the Studio's
        // right-click menu on an image calls it.
        if (parsedUrl === "/__nova_api/media/image-ladder" && req.method === "POST") {
          let mediaBody: any = undefined;
          try {
            mediaBody = (await readJsonBody(req)) as any;
            const body = mediaBody;
            if (!this.projectDir) {
              res.writeHead(400, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
              res.end(JSON.stringify({ success: false, error: "No project directory available" }));
              return;
            }
            if (!body || typeof body.sourcePath !== "string" || body.sourcePath.length === 0) {
              res.writeHead(400, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
              res.end(JSON.stringify({ success: false, error: "sourcePath is required" }));
              return;
            }
            const format =
              body.format === "avif" || body.format === "jpeg" || body.format === "png"
                ? body.format
                : "webp";
            const widths = Array.isArray(body.widths)
              ? body.widths.map((w: unknown) => Number(w)).filter((w: number) => Number.isInteger(w) && w > 0)
              : undefined;
            // A crop is only applied when it is a real box: the numbers have
            // to be finite and the box has to have a positive size.
            let crop: { x: number; y: number; w: number; h: number } | undefined;
            if (body.crop && typeof body.crop === "object") {
              const raw = body.crop as any;
              const x = Number(raw.x);
              const y = Number(raw.y);
              const cw = Number(raw.w);
              const ch = Number(raw.h);
              if ([x, y, cw, ch].every((n: number) => Number.isFinite(n)) && cw > 0 && ch > 0) {
                crop = {
                  x: Math.max(0, Math.round(x)),
                  y: Math.max(0, Math.round(y)),
                  w: Math.round(cw),
                  h: Math.round(ch),
                };
              }
            }

            const ladder = await generateImageLadder({
              projectDir: this.projectDir,
              sourcePath: body.sourcePath,
              formats: [format === "jpeg" ? "jpeg" : (format as "avif" | "webp" | "png")],
              widths,
              quality: typeof body.quality === "number" ? body.quality : undefined,
              crop,
            });

            res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
            res.end(
              JSON.stringify({
                success: true,
                ladder: {
                  sourcePath: ladder.sourcePath,
                  width: ladder.width,
                  height: ladder.height,
                  lqip: ladder.lqip,
                  dominantColor: ladder.dominantColor,
                  srcset: ladder.srcset,
                  pictureHtml: ladder.pictureHtml,
                  variants: ladder.variants,
                },
              })
            );
          } catch (err: any) {
            res.writeHead(400, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
            res.end(
              JSON.stringify({
                success: false,
                error: err?.message || String(err),
                diagnostics: [this.makeMediaDiagnostic(err, mediaBody?.sourcePath)],
              })
            );
          }
          return;
        }

        // Studio API: what an image is - the dimensions, the format, the
        // alpha channel and the file size. Nothing is re-encoded.
        if (parsedUrl === "/__nova_api/media/image-info" && req.method === "POST") {
          let mediaBody: any = undefined;
          try {
            mediaBody = (await readJsonBody(req)) as any;
            const body = mediaBody;
            if (!this.projectDir) {
              res.writeHead(400, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
              res.end(JSON.stringify({ success: false, error: "No project directory available" }));
              return;
            }
            if (!body || typeof body.sourcePath !== "string" || body.sourcePath.length === 0) {
              res.writeHead(400, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
              res.end(JSON.stringify({ success: false, error: "sourcePath is required" }));
              return;
            }
            const info = await readImageInfo({
              projectDir: this.projectDir,
              sourcePath: body.sourcePath,
            });
            res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
            res.end(JSON.stringify({ success: true, info }));
          } catch (err: any) {
            res.writeHead(400, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
            res.end(
              JSON.stringify({
                success: false,
                error: err?.message || String(err),
                diagnostics: [this.makeMediaDiagnostic(err, mediaBody?.sourcePath)],
              })
            );
          }
          return;
        }

        // Studio API: the font catalog, with the real family names.
        if (parsedUrl === "/__nova_api/fonts" && req.method === "GET") {
          const installed = new Set(
            Array.isArray(this.manifest?.settings?.fonts)
              ? this.manifest.settings.fonts.map((font: any) => String(font?.family || ""))
              : []
          );
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
          res.end(
            JSON.stringify({
              success: true,
              families: novaFontCatalog().map((font) => ({ ...font, installed: installed.has(font.family) })),
            })
          );
          return;
        }

        // Studio API: download a font and self-host it. The same code the
        // CLI uses, so the design panel and the terminal behave the same.
        if (parsedUrl === "/__nova_api/fonts/add" && req.method === "POST") {
          if (this.maybeRespondCapability(req, res)) return;
          let fontBody: any = undefined;
          try {
            fontBody = (await readJsonBody(req)) as any;
            const body = fontBody;
            if (!this.projectDir) {
              res.writeHead(400, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
              res.end(JSON.stringify({ success: false, error: "No project directory available" }));
              return;
            }
            if (!body || typeof body.family !== "string" || body.family.trim().length === 0) {
              res.writeHead(400, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
              res.end(JSON.stringify({ success: false, error: "family is required" }));
              return;
            }
            const weight = typeof body.weight === "number" && body.weight > 0 ? body.weight : undefined;
            const downloaded = await downloadFontFile({
              family: body.family,
              weight,
              projectDir: this.projectDir,
              fetchImpl: this.fontFetchImpl,
            });
            if (!downloaded.ok) {
              res.writeHead(400, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
              res.end(JSON.stringify({ success: false, error: downloaded.error }));
              return;
            }
            const added = addFontToManifest(this.projectDir, downloaded.family, downloaded.source, [weight ?? 400], downloaded.metrics);
            if (!added.ok) {
              res.writeHead(400, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
              res.end(JSON.stringify({ success: false, error: added.error }));
              return;
            }
            this.manifest = JSON.parse(fs.readFileSync(path.join(this.projectDir, "nova.project.json"), "utf-8"));
            ProjectPipeline.invalidateProject();
            this.notifyUpdate(path.join(this.projectDir, "nova.project.json"), true);
            res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
            res.end(
              JSON.stringify({
                success: true,
                family: downloaded.family,
                source: downloaded.source,
                bytes: downloaded.bytes,
                fonts: this.manifest?.settings?.fonts || [],
              })
            );
          } catch (err: any) {
            res.writeHead(400, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
            res.end(JSON.stringify({ success: false, error: err?.message || String(err) }));
          }
          return;
        }

        // Studio API: the plugins the project has, with what they declare.
        // The names auto-discover: manifest-declared packages first, then
        // anything installed in node_modules that ships nova.plugin.json.
        if (parsedUrl === "/__nova_api/plugins" && req.method === "GET") {
          const names = discoverPluginPackageNames(
            this.projectDir ?? process.cwd(),
            Object.keys(this.manifest?.packages || {})
          );
          const discovered = this.pluginHost?.discover(names) ?? [];
          const plugins = discovered.map((plugin) => ({
            name: plugin.name,
            declared: plugin.declared,
            apiVersion: plugin.apiVersion,
          }));
          // The @nova/plugins SDK view: the author-facing specs derived from
          // each runtime manifest, registered through the SDK's own path.
          const framework = registerDiscoveredPlugins(
            discovered.map((plugin) => ({ name: plugin.name, manifest: plugin.manifest }))
          );
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
          res.end(
            JSON.stringify({
              success: true,
              plugins,
              framework: {
                plugins: framework.plugins.map((plugin) => ({
                  id: plugin.id,
                  name: plugin.spec.name,
                  version: plugin.spec.version,
                  description: plugin.spec.description,
                  apiExtensions: plugin.spec.apiExtensions,
                  hotReloadChannel: plugin.spec.hotReloadChannel,
                  active: plugin.active,
                })),
                diagnostics: framework.diagnostics,
              },
            })
          );
          return;
        }

        // Studio API: call an operation a plugin exports. The plugin runs in
        // a worker; everything it asks the host for is checked against the
        // approved capabilities.
        if (parsedUrl === "/__nova_api/plugin/call" && req.method === "POST") {
          let pluginBody: any = undefined;
          try {
            pluginBody = (await readJsonBody(req)) as any;
            const body = pluginBody;
            if (!body || typeof body.package !== "string" || body.package.length === 0) {
              res.writeHead(400, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
              res.end(JSON.stringify({ success: false, error: "package is required" }));
              return;
            }
            if (!this.pluginHost) {
              res.writeHead(400, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
              res.end(JSON.stringify({ success: false, error: "The plugin host is not available." }));
              return;
            }
            const names = discoverPluginPackageNames(
              this.projectDir ?? process.cwd(),
              Object.keys(this.manifest?.packages || {})
            );
            const plugin = this.pluginHost.discover(names).find((p) => p.name === body.package);
            if (!plugin) {
              res.writeHead(404, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
              res.end(JSON.stringify({ success: false, error: `The plugin '${body.package}' is not installed.` }));
              return;
            }
            const value = await this.pluginHost.call(
              plugin,
              String(body.operation || ""),
              body.args || {}
            );
            res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
            res.end(
              JSON.stringify({
                success: true,
                value,
                diagnostics: this.pluginHost.getDiagnostics(),
              })
            );
          } catch (err: any) {
            const denied = err?.code === "NOVA-EXT-8002";
            res.writeHead(denied ? 403 : 400, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
            res.end(
              JSON.stringify({
                success: false,
                error: err?.message || String(err),
                denied,
                diagnostics: this.pluginHost ? this.pluginHost.getDiagnostics() : [],
              })
            );
          }
          return;
        }

        // Studio API: extract a video frame into the project assets (MED-02 slice)
        if (parsedUrl === "/__nova_api/media/extract-frame" && req.method === "POST") {
          let mediaBody: any = undefined;
          try {
            mediaBody = (await readJsonBody(req)) as any;
            const body = mediaBody;
            if (!this.projectDir) {
              res.writeHead(400, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
              res.end(JSON.stringify({ success: false, error: "No project directory available" }));
              return;
            }
            if (!body || typeof body.sourcePath !== "string" || body.sourcePath.length === 0) {
              res.writeHead(400, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
              res.end(JSON.stringify({ success: false, error: "sourcePath is required" }));
              return;
            }
            const timeSec = Number(body.timeSec);
            if (!Number.isFinite(timeSec) || timeSec < 0) {
              res.writeHead(400, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
              res.end(JSON.stringify({ success: false, error: "timeSec must be a non-negative number" }));
              return;
            }
            const format = body.format === "png" ? "png" : "jpg";
            const asset = await extractFrameToAsset({
              projectDir: this.projectDir,
              sourcePath: body.sourcePath,
              timeSec,
              format,
              engine: this.getMediaEngine(),
            });
            res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
            res.end(JSON.stringify({ success: true, asset }));
          } catch (err: any) {
            res.writeHead(400, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
            res.end(
              JSON.stringify({
                success: false,
                error: err?.message || String(err),
                // The media job failed (unsupported/invalid media or cancelled).
                diagnostics: [this.makeMediaDiagnostic(err, mediaBody?.sourcePath)],
              })
            );
          }
          return;
        }

        // Studio API: the background removal of an asset (MED-03). The
        // adapter (the model runtime) must be registered for the project;
        // a missing runtime is a diagnosable error, not a crash.
        if (parsedUrl === "/__nova_api/media/cutout" && req.method === "POST") {
          let cutoutBody: any = undefined;
          try {
            cutoutBody = (await readJsonBody(req)) as any;
            const body = cutoutBody;
            if (!this.projectDir) {
              res.writeHead(400, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
              res.end(JSON.stringify({ success: false, error: "No project directory available" }));
              return;
            }
            if (!body || typeof body.sourcePath !== "string" || body.sourcePath.length === 0) {
              res.writeHead(400, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
              res.end(JSON.stringify({ success: false, error: "sourcePath is required" }));
              return;
            }
            const asset = await removeBackgroundToAsset({
              projectDir: this.projectDir,
              sourcePath: body.sourcePath,
              adapterId: typeof body.adapter === "string" && body.adapter ? body.adapter : "default",
            });
            res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
            res.end(JSON.stringify({ success: true, asset }));
          } catch (err: any) {
            res.writeHead(400, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
            res.end(
              JSON.stringify({
                success: false,
                error: err?.message || String(err),
                diagnostics: [this.makeMediaDiagnostic(err, cutoutBody?.sourcePath)],
              })
            );
          }
          return;
        }

        // Studio API: the blur-up placeholder of an image (LQIP). The preview
        // asks for it for every local image so the canvas shows a placeholder
        // instead of an empty box while the real image loads.
        if (parsedUrl === "/__nova_api/media/lqip" && req.method === "POST") {
          let lqipBody: any = undefined;
          try {
            lqipBody = (await readJsonBody(req)) as any;
            const body = lqipBody;
            if (!this.projectDir) {
              res.writeHead(400, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
              res.end(JSON.stringify({ success: false, error: "No project directory available" }));
              return;
            }
            if (!body || typeof body.sourcePath !== "string" || body.sourcePath.length === 0) {
              res.writeHead(400, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
              res.end(JSON.stringify({ success: false, error: "sourcePath is required" }));
              return;
            }
            const placeholder = await generateImagePlaceholder({
              projectDir: this.projectDir,
              sourcePath: body.sourcePath,
              engine: this.getMediaEngine(),
            });
            res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
            res.end(JSON.stringify({ success: true, ...placeholder }));
          } catch (err: any) {
            // A missing image or an unavailable codec is not fatal for the
            // preview: the caller simply keeps the image as it is.
            res.writeHead(400, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
            res.end(
              JSON.stringify({
                success: false,
                error: err?.message || String(err),
                diagnostics: [this.makeMediaDiagnostic(err, lqipBody?.sourcePath)],
              })
            );
          }
          return;
        }

        // Studio API: video trim / crop / convert (MED-02)
        if (
          (parsedUrl === "/__nova_api/media/trim" ||
            parsedUrl === "/__nova_api/media/crop" ||
            parsedUrl === "/__nova_api/media/convert") &&
          req.method === "POST"
        ) {
          let mediaBody: any = undefined;
          try {
            mediaBody = (await readJsonBody(req)) as any;
            const body = mediaBody;
            if (!this.projectDir) {
              res.writeHead(400, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
              res.end(JSON.stringify({ success: false, error: "No project directory available" }));
              return;
            }
            if (!body || typeof body.sourcePath !== "string" || body.sourcePath.length === 0) {
              res.writeHead(400, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
              res.end(JSON.stringify({ success: false, error: "sourcePath is required" }));
              return;
            }
            const preset = body.preset === "webm" ? "webm" : "mp4";
            const ext = preset === "webm" ? "webm" : "mp4";
            const stem =
              path
                .basename(body.sourcePath, path.extname(body.sourcePath))
                .replace(/[^\w.-]+/g, "-")
                .replace(/^-+|-+$/g, "") || "video";

            let params: Record<string, unknown> = { preset };
            let op: string;
            if (parsedUrl === "/__nova_api/media/trim") {
              const start = Number(body.startSec);
              const duration = Number(body.durationSec);
              if (!Number.isFinite(start) || start < 0) {
                res.writeHead(400, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
                res.end(JSON.stringify({ success: false, error: "startSec must be a non-negative number" }));
                return;
              }
              if (!Number.isFinite(duration) || duration <= 0) {
                res.writeHead(400, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
                res.end(JSON.stringify({ success: false, error: "durationSec must be a positive number" }));
                return;
              }
              params.start = start;
              params.duration = duration;
              if (body.copy === true) params.copy = true;
              op = body.copy === true ? "repack" : "trim";
            } else if (parsedUrl === "/__nova_api/media/crop") {
              const crop = body.crop || {};
              const x = Number(crop.x);
              const y = Number(crop.y);
              const w = Number(crop.w);
              const h = Number(crop.h);
              if (![x, y, w, h].every((n) => Number.isFinite(n)) || w <= 0 || h <= 0) {
                res.writeHead(400, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
                res.end(JSON.stringify({ success: false, error: "crop requires finite x/y and positive w/h" }));
                return;
              }
              params.crop = { x, y, w, h };
              op = "crop";
            } else {
              const crf = Number(body.crf);
              if (Number.isFinite(crf)) params.crf = crf;
              const width = Number(body.width);
              if (Number.isFinite(width) && width > 0) params.width = width;
              const height = Number(body.height);
              if (Number.isFinite(height) && height > 0) params.height = height;
              op = "converted";
            }

            const asset = await processMediaToAsset({
              projectDir: this.projectDir,
              sourcePath: body.sourcePath,
              kind: "video.transcode",
              engine: this.getMediaEngine(),
              params,
              fileName: stem + "-" + op + "." + ext,
            });
            res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
            res.end(JSON.stringify({ success: true, asset }));
          } catch (err: any) {
            res.writeHead(400, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
            res.end(
              JSON.stringify({
                success: false,
                error: err?.message || String(err),
                // The media job failed (unsupported/invalid media or cancelled).
                diagnostics: [this.makeMediaDiagnostic(err, mediaBody?.sourcePath)],
              })
            );
          }
          return;
        }

        // Studio API: convert / trim audio (F-50). The audio counterpart of
        // the video trim/convert endpoint - the same engine, one FFmpeg run.
        if (parsedUrl === "/__nova_api/media/audio-convert" && req.method === "POST") {
          let mediaBody: any = undefined;
          try {
            mediaBody = (await readJsonBody(req)) as any;
            const body = mediaBody;
            if (!this.projectDir) {
              res.writeHead(400, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
              res.end(JSON.stringify({ success: false, error: "No project directory available" }));
              return;
            }
            if (!body || typeof body.sourcePath !== "string" || body.sourcePath.length === 0) {
              res.writeHead(400, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
              res.end(JSON.stringify({ success: false, error: "sourcePath is required" }));
              return;
            }
            const preset = ["mp3", "ogg", "m4a"].includes(body.preset) ? body.preset : "mp3";
            const bitrate = typeof body.bitrate === "string" && /^\d{2,3}k$/.test(body.bitrate) ? body.bitrate : undefined;
            const startSec = Number(body.startSec);
            const durationSec = Number(body.durationSec);
            const params: Record<string, unknown> = { preset };
            if (bitrate) params.bitrate = bitrate;
            const trim = Number.isFinite(startSec) && startSec >= 0 && Number.isFinite(durationSec) && durationSec > 0;
            if (trim) {
              params.start = startSec;
              params.duration = durationSec;
            }
            const stem =
              path
                .basename(body.sourcePath, path.extname(body.sourcePath))
                .replace(/[^\w.-]+/g, "-")
                .replace(/^-+|-+$/g, "") || "audio";

            const asset = await processMediaToAsset({
              projectDir: this.projectDir,
              sourcePath: body.sourcePath,
              kind: "audio.transcode",
              engine: this.getMediaEngine(),
              params,
              fileName: stem + (trim ? "-trim" : "") + "." + preset,
              subdir: "audio",
            });
            res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
            res.end(JSON.stringify({ success: true, asset }));
          } catch (err: any) {
            res.writeHead(400, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
            res.end(
              JSON.stringify({
                success: false,
                error: err?.message || String(err),
                diagnostics: [this.makeMediaDiagnostic(err, mediaBody?.sourcePath)],
              })
            );
          }
          return;
        }

        // Project asset files (AST-01): serve <projectDir>/assets/** so previews render them.
        if (parsedUrl.startsWith("/assets/") && req.method === "GET") {
          try {
            if (!this.projectDir) {
              res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
              res.end("Not found");
              return;
            }
            const abs = assertPathInside(this.projectDir, path.join(this.projectDir, parsedUrl.slice(1)), "Asset file");
            if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
              // The preview asked for a resource that does not exist (RUN-6002).
              this.recordRuntimeDiagnostic(
                DiagnosticCodes.RUN_RESOURCE_FAILED,
                `The preview requested '${parsedUrl.slice(1)}', but that file does not exist.`
              );
              res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
              res.end("Not found");
              return;
            }
            const ext = path.extname(abs).slice(1).toLowerCase();
            res.writeHead(200, {
              "Content-Type": ASSET_MIME_TYPES[ext] || "application/octet-stream",
              "Cache-Control": "no-cache",
            });
            res.end(fs.readFileSync(abs));
          } catch (err) {
            res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
            res.end("Forbidden");
          }
          return;
        }

        // Catch-all for unhandled /__nova_api/* endpoints: return 404 JSON
        if (parsedUrl.startsWith("/__nova_api/")) {
          res.writeHead(404, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
          res.end(JSON.stringify({ success: false, error: `API endpoint '${parsedUrl}' not found.` }));
          return;
        }

        // Resolve the route key outside the try so the catch block can also access it
        // (const declarations inside a try block are not visible in the sibling catch block).
        let routeEntryFile: string | undefined;
        if (this.manifest?.routes && typeof this.manifest.routes === "object") {
          if (this.manifest.routes[parsedUrl]) {
            routeEntryFile = this.manifest.routes[parsedUrl];
          }
        }
        const routeKey = routeEntryFile ? path.resolve(routeEntryFile) : "__entry__";
        // The route's layout component (the chrome around the route's content).
        const routeLayoutFile =
          this.manifest?.routeLayouts && typeof this.manifest.routeLayouts === "object"
            ? this.manifest.routeLayouts[parsedUrl]
            : undefined;
        const routeLayout =
          typeof routeLayoutFile === "string" && routeLayoutFile.length > 0
            ? path.basename(routeLayoutFile).replace(/\.nv$/i, "")
            : undefined;

        try {
          // If part of a Nova project, execute through the revision-aware async coalescing pipeline
          if (projectDir && fs.existsSync(path.join(projectDir, "nova.project.json"))) {
            let result: PipelineResult;
            try {
              result = await this.pipelineScheduler.run(projectDir, {
                enableLiveReload: true,
                enableStudioBridge: true,
                port,
                projectRevision: this.currentVersion,
                entryFile: routeEntryFile,
                layout: routeLayout,
                replay: this.replayRecordingEnabled ? { enabled: true } : undefined,
              });
            } catch (err: any) {
              // The pipeline was cancelled or the worker failed: serve the last
              // good preview when we have one, otherwise report the failure.
              const lastGoodOnError = this.getLastGoodHtml(routeKey);
              if (lastGoodOnError) {
                const staleHtml = injectStaleWarning(lastGoodOnError, [
                  {
                    id: "diag-pipeline-cancelled",
                    code: DiagnosticCodes.PROJ_MALFORMED_FORMAT,
                    severity: "warning",
                    impact: "degraded",
                    recovery: "continue",
                    origin: "nova-pipeline",
                    title: "Compilation superseded",
                    message: err?.message || "The compilation was superseded by a newer edit.",
                    fingerprint: "fp:pipeline-cancelled",
                    projectRevision: this.currentVersion,
                    primary: { uri: routeEntryFile || "project", start: 0, end: 0 },
                  },
                ]);
                res.writeHead(200, {
                  "Content-Type": "text/html; charset=utf-8",
                  "X-Nova-Status": "stale-preview",
                 ...previewHeadersFor(this.manifest),                });
                 res.end(this.injectEnvConfig(staleHtml));
                 return;
              }
              res.writeHead(503, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
              res.end(JSON.stringify({ success: false, error: err?.message || String(err) }));
              return;
            }

            if (result.success && result.html) {
              // F-82: the page carries TS islands - bundle them before the
              // page is served, so the runtime imports real JS modules.
              const htmlToServe = await this.bundleIslandsInHtml(result.html);
              this.setLastGoodHtml(routeKey, htmlToServe);
              res.writeHead(200, {
                "Content-Type": "text/html; charset=utf-8",
                "X-Nova-Status": "fresh",
                // GAP-SEC-04: the preview may not load anything from the
                // network, frame other pages or navigate the top window.
                "Content-Security-Policy": buildPreviewCsp(this.manifest),
                "X-Content-Type-Options": "nosniff",
                "Referrer-Policy": "same-origin",
              });
              res.end(this.injectEnvConfig(htmlToServe));
              return;
            }

            // If compilation failed but we have a previous successful preview,
            // serve it with a visible stale preview warning and current diagnostics!
            const lastGood = this.getLastGoodHtml(routeKey);
            if (lastGood) {
              const staleHtml = injectStaleWarning(lastGood, result.diagnostics);
              res.writeHead(200, {
                "Content-Type": "text/html; charset=utf-8",
                "X-Nova-Status": "stale-preview",
              ...previewHeadersFor(this.manifest),              });
              res.end(this.injectEnvConfig(staleHtml));
              return;
            }

            // No previous preview exists: render diagnostic page
            const errorList = result.diagnostics
              .filter((d) => d.severity === "error")
              .map((d) => `<li><strong>${escapeHtml(d.code)}</strong>: ${escapeHtml(d.message)}</li>`)
              .join("\n");

            const diagPage = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>Nova Build Diagnostics</title>
  <style>
    body { font-family: -apple-system, sans-serif; background: #0f172a; color: #f8fafc; padding: 2rem; }
    .card { max-width: 650px; margin: 2rem auto; background: #1e293b; padding: 1.5rem; border-radius: 8px; border-left: 4px solid #ef4444; }
    h1 { font-size: 1.25rem; color: #f87171; margin-bottom: 1rem; }
    ul { margin-left: 1.5rem; }
    li { margin-bottom: 0.5rem; font-size: 0.95rem; }
  </style>
</head>
<body>
  <div class="card">
    <h1>Nova Build Diagnostics (Compilation Blocked)</h1>
    <ul>${errorList || "<li>Invalid syntax or missing root element</li>"}</ul>
  </div>
</body>
</html>`;
            res.writeHead(200, {
              "Content-Type": "text/html; charset=utf-8",
              "X-Nova-Status": "error",
            });
            res.end(diagPage);
            return;
          }

          // Fallback for standalone single file
          if (!fs.existsSync(entryOrProject)) {
            res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
            res.end("Entry file not found.");
            return;
          }

          const source = fs.readFileSync(entryOrProject, "utf-8");
          const tokenizer = new Tokenizer(source);
          const tokens = tokenizer.tokenize();
          const parser = new Parser(tokens, entryOrProject, 1, this.currentVersion);
          const result = parser.parse();

          const hasErrors = result.diagnostics.some((d) => d.severity === "error");

          if (hasErrors || !result.root) {
            const lastGood = this.getLastGoodHtml(routeKey);
            if (lastGood) {
              const staleHtml = injectStaleWarning(lastGood, result.diagnostics);
              res.writeHead(200, {
                "Content-Type": "text/html; charset=utf-8",
                "X-Nova-Status": "stale-preview",
              ...previewHeadersFor(this.manifest),              });
              res.end(this.injectEnvConfig(staleHtml));
              return;
            }

            const errorList = result.diagnostics
              .filter((d) => d.severity === "error")
              .map((d) => `<li><strong>${escapeHtml(d.code)}</strong>: ${escapeHtml(d.message)}</li>`)
              .join("\n");

            const diagnosticsPage = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>Nova Build Diagnostics</title>
  <style>
    body { font-family: -apple-system, sans-serif; background: #0f172a; color: #f8fafc; padding: 2rem; }
    .card { max-width: 650px; margin: 2rem auto; background: #1e293b; padding: 1.5rem; border-radius: 8px; border-left: 4px solid #ef4444; }
    h1 { font-size: 1.25rem; color: #f87171; margin-bottom: 1rem; }
    ul { margin-left: 1.5rem; }
    li { margin-bottom: 0.5rem; font-size: 0.95rem; }
  </style>
</head>
<body>
  <div class="card">
    <h1>Nova Build Diagnostics (Compilation Blocked)</h1>
    <ul>${errorList || "<li>Invalid syntax or missing root element</li>"}</ul>
  </div>
</body>
</html>`;
            res.writeHead(200, {
              "Content-Type": "text/html; charset=utf-8",
              "X-Nova-Status": "error",
            });
            res.end(diagnosticsPage);
            return;
          }

          const html = this.compiler.compileToHtml(result.root, {
            enableLiveReload: true,
            enableStudioBridge: true,
            title: path.basename(entryOrProject),
            motion: this.projectMotion,
            // The design tokens have to reach the preview, or the design
            // panel would change nothing the author can see.
            theme: this.manifest?.settings?.theme,
            themePreset: this.manifest?.settings?.themePreset,
            themeTokens: this.manifest?.settings?.themeTokens,
            fonts: this.manifest?.settings?.fonts,
            scripts: this.manifest?.settings?.scripts,
            stores: this.manifest?.stores,
            // The contract and the real-time streams: the preview behaves like
            // the exported page.
            contract: this.contract,
            realtime: this.realtimeConfig(),
            replay: this.replayRecordingEnabled
              ? { enabled: true }
              : (this.manifest?.settings as
                  | { replay?: { enabled?: boolean; maxEvents?: number } }
                  | undefined)?.replay,
          });
          const htmlToServe = await this.bundleIslandsInHtml(html);

          this.setLastGoodHtml(routeKey, htmlToServe);
          res.writeHead(200, {
            "Content-Type": "text/html; charset=utf-8",
            "X-Nova-Status": "fresh",
          });
          res.end(this.injectEnvConfig(htmlToServe));
        } catch {
          const lastGood = this.getLastGoodHtml(routeKey);
          if (lastGood) {
            res.writeHead(200, {
              "Content-Type": "text/html; charset=utf-8",
              "X-Nova-Status": "stale-preview",
            ...previewHeadersFor(this.manifest),            });
            res.end(this.injectEnvConfig(lastGood));
          } else {
            res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
            res.end("Internal compilation error.");
          }
        }
      });

      const listeningServer = this.server;
      listeningServer.listen(port, host, () => {
        // Port 0 asks the OS to assign a free port; the request handler's Host allow-list must
        // use that actual port or every request is rejected with 403.
        const address = listeningServer.address();
        const actualPort = address && typeof address === "object" ? address.port : port;
        permittedHosts.add(`127.0.0.1:${actualPort}`);
        permittedHosts.add(`localhost:${actualPort}`);
        permittedHosts.add(`[::1]:${actualPort}`);
        this.boundPort = actualPort;
        resolve(actualPort);
      });

      this.server.on("error", (err) => {
        reject(err);
      });
    });
  }

  public notifyUpdate(uriOrFromInternalEdit?: string | boolean, fromInternalEdit = false): void {
    let isInternal = false;
    let _uri: string | undefined;

    if (typeof uriOrFromInternalEdit === "boolean") {
      isInternal = uriOrFromInternalEdit;
    } else if (typeof uriOrFromInternalEdit === "string") {
      _uri = uriOrFromInternalEdit;
      isInternal = fromInternalEdit;
    }

    this.currentVersion++;
    invalidateNovaFilesCache();

    if (!isInternal) {
      let matchesInternal = false;
      if (this.entryFilePath && this.lastInternalContent !== undefined) {
        try {
          if (fs.existsSync(this.entryFilePath)) {
            const currentDisk = fs.readFileSync(this.entryFilePath, "utf-8");
            if (currentDisk === this.lastInternalContent) {
              matchesInternal = true;
            }
          }
        } catch {}
      }

      if (!matchesInternal) {
        this.currentDocument = undefined; // Force fresh document reload on genuine external edits
        this.lastInternalContent = undefined;
      }
    }

    for (const client of this.sseClients) {
      this.sseReflows++;
      try {
        client.write("data: reload\n\n");
      } catch {
        this.sseClients.delete(client);
      }
    }
  }

  public stop(): Promise<void> {
    // The cleanup runs *before* the promise is created: code after a `return`
    // is unreachable, and TypeScript does not apply narrowing there.
    void this.analysisScheduler.dispose();
    void this.pipelineScheduler.dispose();
    void this.assetIndexScheduler.dispose();
    this.memoryGovernor.stop();
    // The shared media engine owns the image worker and the FFmpeg processes.
    const mediaEngine = this.mediaEngine;
    this.mediaEngine = undefined;
    if (mediaEngine !== undefined) {
      void mediaEngine.close();
    }

    return new Promise((resolve) => {
      for (const client of this.sseClients) {
        try {
          client.end();
        } catch {}
      }
      this.sseClients.clear();

      if (this.server) {
        this.server.close(() => resolve());
        // Idle keep-alive sockets would otherwise keep the close callback pending forever.
        (this.server as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
      } else {
        resolve();
      }
    });
  }
}




