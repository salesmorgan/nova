/**
 * @nova/web-engine - HTML/CSS Compiler, Unified Project Pipeline & Dev Server
 * Renders Nova ElementNode trees to standard web output without third-party frameworks.
 */

import * as http from "node:http";
import * as fs from "node:fs";
import * as path from "node:path";
import * as crypto from "node:crypto";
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
  NovaFontSpec,
  NovaThemeAnimationConfig,
  ProjectGraph,
  validateProjectManifest,
  ProjectDocument,
  DocumentOperation,
  ComponentInstantiation,
  ComponentResolution,
  ComponentResolver,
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
import { PluginHost, type CapabilityResolver } from "./plugin-host.js";
import { createMediaEngine } from "@nova/media";
import type { MediaEngine, MediaEngineStats } from "@nova/media";
import { PipelineScheduler } from "./pipeline.scheduler.js";
import { AssetIndexScheduler } from "./assets.scheduler.js";
import { extractFrameToAsset, processMediaToAsset } from "./media.js";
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
  themeTokens?: NovaThemeTokens;
  /** The self-hosted fonts: an @font-face per file, the first one is the page's font. */
  fonts?: NovaFontSpec[];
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

/** Merge component props over state into a single lookup scope for interpolation. */
function mergeScope(
  props?: Record<string, string | number | boolean>,
  state?: Record<string, string | number | boolean>
): Record<string, any> {
  return { ...(props || {}), ...(state || {}) };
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
  private activeMotionNames: Set<string> | null = null;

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
              morphNode(document.body, next.body);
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
          let curr = e.target;
          while (curr && curr !== document.body && curr !== document.documentElement) {
            const id = curr.getAttribute("data-nova-id");
            if (id) {
              // An element that carries an action is a button, not a thing to
              // select: the author clicks it to see what it does. This handler runs
              // in the capture phase, so swallowing the click here would stop the
              // action before it ever fires.
              if (curr.hasAttribute("data-nova-action") || curr.hasAttribute("data-nova-submit")) return;
              e.preventDefault();
              e.stopPropagation();
              updateOverlay(id);
              window.parent.postMessage({ type: "nova:select", id }, "*");
              return;
            }
            curr = curr.parentElement;
          }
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
          if (target.el && target.el.tagName === "VIDEO") {
            currentTime = target.el.currentTime || 0;
            duration = isFinite(target.el.duration) ? target.el.duration : 0;
          }
          try {
            window.parent.postMessage({
              type: "nova:contextmenu",
              id: target.id,
              x: e.clientX,
              y: e.clientY,
              currentTime: currentTime,
              duration: duration,
            }, "*");
          } catch (err) {}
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
              window.parent.postMessage({ type: "nova:canvas_drag_start", nodeId: target.id }, "*");
            } catch {}
          }
        });

        document.addEventListener("dragend", () => {
          localDraggedId = null;
          dropIndicator.style.display = "none";
          try {
            window.parent.postMessage({ type: "nova:canvas_drag_end" }, "*");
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
            try {
              window.parent.postMessage({
                type: "nova:canvas_drop",
                drag: dragPayload,
                targetId: activeDropTargetId,
                position: activeDropPos
              }, "*");
            } catch {}
          }
          localDraggedId = null;
          activeDropTargetId = null;
          activeDropPos = null;
        });

        window.addEventListener("message", (e) => {
          if (e.origin !== window.location.origin) return;
          // GAP-SEC-04: the preview only listens to its parent (the Studio),
          // not to anything else that shares the origin.
          if (window.parent && e.source !== window.parent) return;
          if (!e.data) return;
          if (e.data.type === "nova:highlight") {
            updateOverlay(e.data.id);
          } else if (e.data.type === "nova:parent_drag_start") {
            parentDragActive = e.data.drag;
          } else if (e.data.type === "nova:parent_drag_end") {
            parentDragActive = null;
            dropIndicator.style.display = "none";
          }
        });

        window.addEventListener("resize", () => {
          if (selectedId) updateOverlay(selectedId);
        });
        window.addEventListener("scroll", () => {
          if (selectedId) updateOverlay(selectedId);
        });

        // Notify parent studio that bridge is loaded and ready
        try {
          window.parent.postMessage({ type: "nova:bridge_ready", selectedId }, "*");
        } catch {}
      })();
    </script>`
      : "";

    const hasReactivity = Boolean(options.enableReactivity || (options.state && Object.keys(options.state).length > 0));
    const reactivityScript = hasReactivity
      ? `
    <script id="__nova_reactivity">
      (() => {
        window.__nova_state = Object.assign({}, ${safeJsonForScript(options.state || {})});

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
        var __novaRetryLimit = 3;
        var __novaStaleMs = 30000;

        function __novaCacheEntry(url) {
          var entry = __novaCache[url];
          if (!entry) {
            entry = __novaCache[url] = { data: undefined, error: null, at: 0, promise: null, controller: null, keys: {} };
          }
          return entry;
        }

        function __novaStateOf(url, key, loading, data, error) {
          return {
            loading: loading,
            data: data,
            error: error,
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

        function __novaFetch(url, key, attempt, force) {
          var entry = __novaCacheEntry(url);
          entry.keys[key] = true;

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

        window.__nova_load = function(url, key) {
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

        // ------------------------------------------------------------------
        // Client-side routing
        // ------------------------------------------------------------------
        // The compiler emits every route's markup as a template, so the app
        // switches the route without a reload: the query cache - and with it
        // the data that was already fetched - survives the navigation.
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

        window.__nova_navigate = function(route, push) {
          var tpl = document.querySelector('template[data-nova-route="' + route + '"]');
          if (!tpl) {
            window.location.href = route;
            return;
          }
          var holder = __novaRouteHolder();
          var content = document.createElement('div');
          content.setAttribute('data-nova-route-content', '');
          content.innerHTML = tpl.innerHTML;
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
          // The data the route needs is loaded (and prefetched) through the
          // query cache, so it is there when the route appears.
          var info = (window.__nova_routes || {})[route];
          if (info && info.loads) {
            for (var k = 0; k < info.loads.length; k++) {
              window.__nova_prefetch(info.loads[k]);
            }
          }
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
          if (!document.querySelector('template[data-nova-route="' + href + '"]')) return;
          event.preventDefault();
          window.__nova_navigate(href, true);
        }, true);

        // The prefetch: hovering a link warms the cache for the route, so
        // the data is already there when the route appears.
        document.addEventListener('pointerover', function(event) {
          var target = event.target;
          var link = target && target.closest ? target.closest('a[href]') : null;
          if (!link) return;
          var href = link.getAttribute('href') || '';
          if (href.charAt(0) !== '/') return;
          var info = (window.__nova_routes || {})[href];
          if (!info || !info.loads) return;
          for (var i = 0; i < info.loads.length; i++) {
            window.__nova_prefetch(info.loads[i]);
          }
        }, { passive: true });

        document.addEventListener('focusin', function(event) {
          var target = event.target;
          var link = target && target.closest ? target.closest('a[href]') : null;
          if (!link) return;
          var href = link.getAttribute('href') || '';
          if (href.charAt(0) !== '/') return;
          var info = (window.__nova_routes || {})[href];
          if (!info || !info.loads) return;
          for (var j = 0; j < info.loads.length; j++) {
            window.__nova_prefetch(info.loads[j]);
          }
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
          res.replace(/\\{([A-Za-z0-9_.]+)\\}/g, function(match, name) {
            var value = __novaResolve(name);
            return value === undefined || value === null ? match : String(value);
          });
          return res;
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

        function __novaSubstituteIn(template, scope) {
          return String(template).replace(/\\{([A-Za-z0-9_.]+)\\}/g, function(match, name) {
            var value = __novaResolveIn(scope, name);
            return value === undefined || value === null ? match : String(value);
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

        function __novaApplyRuntimeParts() {
          // The conditions: show the branch whose condition holds.
          var nodes = document.querySelectorAll('[data-nova-if]');
          for (var i = 0; i < nodes.length; i++) {
            var node = nodes[i];
            var content = node.querySelector('[data-nova-if-content]');
            if (!content) continue;
            var holds = __novaEvalCondition(node.getAttribute('data-nova-if') || '', __novaScope());
            var branch = holds ? 'then' : 'else';
            if (content.getAttribute('data-nova-branch') === branch) continue;
            var tpl = node.querySelector('template[data-nova-branch="' + branch + '"]');
            if (!tpl) continue;
            content.innerHTML = tpl.innerHTML;
            content.setAttribute('data-nova-branch', branch);
          }

          // The repeats: one copy of the body per item.
          var loops = document.querySelectorAll('[data-nova-for]');
          for (var j = 0; j < loops.length; j++) {
            var loop = loops[j];
            var loopContent = loop.querySelector('[data-nova-for-content]');
            var body = loop.querySelector('template[data-nova-for-body]');
            if (!loopContent || !body) continue;
            var each = loop.getAttribute('data-nova-each') || 'item';
            var collection = __novaResolveIn(__novaScope(), loop.getAttribute('data-nova-for') || '');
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
              var scope = __novaScope();
              scope[each] = collection[m];
              scope[each + '_index'] = m;
              scope['index'] = m;
              html += __novaSubstituteIn(body.innerHTML, scope);
            }
            loopContent.innerHTML = html;
          }
        }

        // The evaluator and the applier are exposed: a test can drive them,
        // and an app can use the evaluator for its own conditions.
        window.__nova_eval = __novaEvalCondition;
        window.__nova_apply_parts = __novaApplyRuntimeParts;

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

        window.setNovaState = function(key, val, skipPost, actionName) {
          const oldVal = window.__nova_state[key];
          window.__nova_state[key] = val;
          document.querySelectorAll('[data-nova-bind]').forEach(el => {
            const bindingAttr = el.getAttribute('data-nova-bind') || '';
            const bindings = bindingAttr.split(',');
            bindings.forEach(binding => {
              const [prop, stateKey] = binding.trim().split(':');
              if (stateKey === key) {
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
        // The data sources are fetched last: the runtime has to exist before
        // the first one publishes its state.
        (function() {
          var loads = ${safeJsonForScript(options.loads || {})};
          for (var key in loads) {
            window.__nova_state[key] = window.__nova_load(loads[key], key);
          }
        })();
        // The conditions and the repeats are applied once the page is there.
        if (document.readyState === 'loading') {
          document.addEventListener('DOMContentLoaded', function () {
            try { __novaApplyRuntimeParts(); } catch (e) {}
          });
        } else {
          try { __novaApplyRuntimeParts(); } catch (e) {}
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
      })();
    </script>`
      : "";

    const actionDispatcherScript = `
    <script>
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
        const target = form || apiForm;
        const url = target && target.getAttribute('action') ? target.getAttribute('action') : '';
        if (!url) return;
        const isRemote = /^https?:\/\//.test(url) || url.charAt(0) === '/';
        if (!isRemote) return;

        const resultKey = target.getAttribute('result') || '';
        const method = (target.getAttribute('method') || 'post').toLowerCase() === 'get' ? 'GET' : 'POST';
        const payload = {};
        const fields = target.querySelectorAll('input, textarea, select');
        for (let i = 0; i < fields.length; i++) {
          const field = fields[i];
          const name = field.getAttribute('name');
          if (!name) continue;
          payload[name] = field.type === 'checkbox' ? field.checked : field.value;
        }

        fetch(url, {
          method: method,
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          credentials: 'same-origin',
          body: method === 'GET' ? undefined : JSON.stringify(payload)
        })
          .then(function(res) {
            return res.json().then(function(data) { return { ok: res.ok, data: data }; });
          })
          .then(function(res) {
            if (resultKey) window.setNovaState(resultKey, res.data, false, 'form ' + url);
            window.dispatchEvent(new CustomEvent('nova:form-result', {
              detail: { ok: res.ok, data: res.data, url: url, result: resultKey },
              bubbles: true
            }));
          })
          .catch(function(err) {
            if (resultKey) {
              window.setNovaState(resultKey, { error: err && err.message ? err.message : String(err) }, false, 'form ' + url);
            }
            window.dispatchEvent(new CustomEvent('nova:form-result', {
              detail: { ok: false, error: err && err.message ? err.message : String(err), url: url, result: resultKey },
              bubbles: true
            }));
          });
      });
    </script>`;

    const tokens = options.themeTokens || {};
    const isLightTheme = options.theme === "light";
    const bgBody = sanitizeThemeValue(tokens.backgroundColor, isLightTheme ? "#f8fafc" : "#0f172a");
    const textBody = sanitizeThemeValue(tokens.textColor, isLightTheme ? "#0f172a" : "#f8fafc");
    const bgContainer = isLightTheme ? "#ffffff" : "#1e293b";
    const borderContainer = isLightTheme ? "border: 1px solid #e2e8f0;" : "";
    const primaryColor = sanitizeThemeValue(tokens.primaryColor, isLightTheme ? "#0284c7" : "#38bdf8");
    const secondaryColor = sanitizeThemeValue(tokens.secondaryColor, isLightTheme ? "#38bdf8" : "#818cf8");
    const accentColor = sanitizeThemeValue(tokens.accentColor, isLightTheme ? "#f59e0b" : "#ec4899");
    const borderRadius = sanitizeThemeValue(tokens.borderRadius, "12px");
    const btnText = isLightTheme ? "#ffffff" : "#0f172a";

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
      fontFamilies.push(`"${family}"`);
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
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${title}</title>
  <style>
    ${fontFaceCss}${gradientCss}    :root {
      --nova-primary: ${primaryColor};
      --nova-secondary: ${secondaryColor};
      --nova-accent: ${accentColor};
      --nova-bg: ${bgBody};
      --nova-text: ${textBody};
      --nova-radius: ${borderRadius};
      --nova-font: ${fontStack};
      --nova-gradient: ${gradientValue || "none"};
    }

    /* Default Nova Engine Canvas CSS */
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { font-family: var(--nova-font, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif); background: ${bgBody}; color: ${textBody}; padding: 2rem; min-height: 100vh; }
    .app-container { max-width: 800px; margin: 0 auto; background: ${bgContainer}; ${borderContainer} border-radius: var(--nova-radius); padding: 2rem; box-shadow: 0 4px 6px -1px rgb(0 0 0 / 0.1); backdrop-filter: blur(12px); }
    .hero-title { font-size: 2rem; font-weight: bold; margin-bottom: 1rem; color: ${primaryColor}; }
    .primary-btn { background: ${primaryColor}; color: ${btnText}; border: none; padding: 0.75rem 1.5rem; border-radius: var(--nova-radius); font-weight: 600; cursor: pointer; transition: background 0.2s, transform 0.15s; }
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
  </style>
</head>
<body>
  ${bodyHtml}
  ${reactivityScript}
  ${actionDispatcherScript}
  ${studioBridgeScript}
  ${motionRuntimeScript}
  ${dialogRuntime}
  ${liveReloadScript}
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
    componentProps?: Record<string, string | number | boolean>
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
          componentProps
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
      componentProps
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
    componentProps?: Record<string, string | number | boolean>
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
        ...(componentProps || {}),
        ...(componentState || {}),
      };
      const eachVar = String(node.attributes?.each || "item").trim();
      const inExpr = String(node.attributes?.in || "").trim();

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
      const renderBody = async (items: any[]): Promise<string> => {
        let body = "";
        for (let idx = 0; idx < items.length; idx++) {
          cancellationToken?.throwIfCancelled();
          const item = items[idx];
          const loopScope = {
            ...mergedScope,
            [eachVar]: item,
            index: idx,
            [`${eachVar}_index`]: idx,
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
      const activeBody = await renderBody(collection as any[]);
      const bridgeAttr = enableStudioBridge && node.id ? ` data-nova-id="${escapeHtml(node.id)}"` : "";
      return (
        `<div data-nova-for="${escapeHtml(inExpr)}" data-nova-each="${escapeHtml(eachVar)}"${bridgeAttr} style="display: contents;">` +
        `<div data-nova-for-content>${activeBody}</div>` +
        `<template data-nova-for-body>${activeBody}</template>` +
        `</div>`
      );
    }

    const elementSpec = NOVA_ELEMENT_CATALOG[node.tag];
    const htmlTag = elementSpec ? elementSpec.html : "div";
    const isVoid = elementSpec ? elementSpec.void : false;

    const attrs: string[] = [];
    const bindingParts: string[] = [];
    if (enableStudioBridge && node.id) {
      attrs.push(`data-nova-id="${escapeHtml(node.id)}"`);
    }

    let mergedScope: Record<string, any> | null = null;

    for (const [k, v] of Object.entries(node.attributes)) {
      cancellationToken?.throwIfCancelled();
      if (k === "content" || k === "label" || k.toLowerCase() === "style") continue;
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
      // Motion reference: `animation: "fadeIn, slideUp"` -> data-nv-anim.
      if (k.toLowerCase() === "animation") {
        let names = parseAnimationNames(v);
        if (this.activeMotionNames) names = names.filter((n) => this.activeMotionNames!.has(n));
        if (names.length > 0) attrs.push(`${MOTION_ATTR}="${escapeHtml(names.join(" "))}"`);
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
          const rVal = resolveValue(varName, (mergedScope ??= mergeScope(componentProps, componentState)));
          if (rVal !== undefined) {
            rawVal = rawVal.split(`{${varName}}`).join(String(rVal));
          }
        }
      }

      const sanitizedVal = sanitizeAttributeValue(safeAttrName, rawVal);
      if (sanitizedVal !== "") attrs.push(`${escapeHtml(safeAttrName)}="${sanitizedVal}"`);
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
          const rVal = resolveValue(varName, (mergedScope ??= mergeScope(componentProps, componentState)));
          if (rVal !== undefined) {
            resolvedContent = resolvedContent.split(`{${varName}}`).join(String(rVal));
          }
        }
      }
      content += escapeHtml(resolvedContent);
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

    const attrStr = attrs.length > 0 ? " " + attrs.join(" ") : "";
    if (isVoid) return `<${htmlTag}${attrStr} />`;

    for (const child of node.children) {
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
            const rVal = resolveValue(varName, (mergedScope ??= mergeScope(componentProps, componentState)));
            if (rVal !== undefined) {
              textVal = textVal.split(`{${varName}}`).join(String(rVal));
            }
          }
        }
        content += escapeHtml(textVal);
      } else {
        content += await this.renderNodeAsync(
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
    componentProps?: Record<string, string | number | boolean>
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
          componentProps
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
      componentProps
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
    componentProps?: Record<string, string | number | boolean>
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
        ...(componentProps || {}),
        ...(componentState || {}),
      };
      const eachVar = String(node.attributes?.each || "item").trim();
      const inExpr = String(node.attributes?.in || "").trim();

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
      const renderBody = (items: any[]): string => {
        let body = "";
        for (let idx = 0; idx < items.length; idx++) {
          cancellationToken?.throwIfCancelled();
          const item = items[idx];
          const loopScope = {
            ...mergedScope,
            [eachVar]: item,
            index: idx,
            [`${eachVar}_index`]: idx,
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
      const activeBody = renderBody(collection as any[]);
      const bridgeAttr = enableStudioBridge && node.id ? ` data-nova-id="${escapeHtml(node.id)}"` : "";
      return (
        `<div data-nova-for="${escapeHtml(inExpr)}" data-nova-each="${escapeHtml(eachVar)}"${bridgeAttr} style="display: contents;">` +
        `<div data-nova-for-content>${activeBody}</div>` +
        `<template data-nova-for-body>${activeBody}</template>` +
        `</div>`
      );
    }

    // Safe tag mapping: unknown tags fall back to <div>, so arbitrary/unsafe
    // tags (<script>, <iframe>, ...) can never be emitted.
    const elementSpec = NOVA_ELEMENT_CATALOG[node.tag];
    const htmlTag = elementSpec ? elementSpec.html : "div";
    const isVoid = elementSpec ? elementSpec.void : false;

    const attrs: string[] = [];
    const bindingParts: string[] = [];
    if (enableStudioBridge && node.id) {
      attrs.push(`data-nova-id="${escapeHtml(node.id)}"`);
    }

    let mergedScope: Record<string, any> | null = null;

    for (const [k, v] of Object.entries(node.attributes)) {
      if (k === "content" || k === "label") continue; // Rendered into element inner content
      // Explicitly reject raw 'style' attribute regardless of origin; styles must come from node.styles
      if (k.toLowerCase() === "style") continue;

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

      // Motion reference: `animation: "fadeIn, slideUp"` -> data-nv-anim.
      if (k.toLowerCase() === "animation") {
        let names = parseAnimationNames(v);
        if (this.activeMotionNames) names = names.filter((n) => this.activeMotionNames!.has(n));
        if (names.length > 0) attrs.push(`${MOTION_ATTR}="${escapeHtml(names.join(" "))}"`);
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
          const rVal = resolveValue(varName, (mergedScope ??= mergeScope(componentProps, componentState)));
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
          const rVal = resolveValue(varName, (mergedScope ??= mergeScope(componentProps, componentState)));
          if (rVal !== undefined) {
            resolvedContent = resolvedContent.split(`{${varName}}`).join(String(rVal));
          }
        }
      }
      content += escapeHtml(resolvedContent);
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

    const attrStr = attrs.length > 0 ? " " + attrs.join(" ") : "";
    if (isVoid) {
      return `<${htmlTag}${attrStr} />`;
    }

    for (const child of node.children) {
      cancellationToken?.throwIfCancelled();
      if (typeof child === "string") {
        let textVal = child;
        const matches = child.match(INTERPOLATION_RE);
        if (matches) {
          for (const m of matches) {
            const varName = m.slice(1, -1);
            const rVal = resolveValue(varName, (mergedScope ??= mergeScope(componentProps, componentState)));
            if (rVal !== undefined) {
              textVal = textVal.split(`{${varName}}`).join(String(rVal));
            }
          }
        }
        content += escapeHtml(textVal);
      } else {
        content += this.renderNode(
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

    const componentHtml = renderNovaComponent(node, content, mergedScope ?? null, enableStudioBridge, this.activeMotionNames);
    if (componentHtml !== null) return componentHtml;
    return `<${htmlTag}${attrStr}>${content}</${htmlTag}>`;
  }
}

export * from "./plugin-host.js";
export { novaIconNames } from "./icons.js";
export { novaFontCatalog, findNovaFontFamily, googleFontsCssUrl, NOVA_FONT_CATALOG } from "./font-catalog.js";
export { downloadFontFile, addFontToManifest, fontSlug } from "./font-download.js";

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
  themeTokens?: NovaThemeTokens;
  /** The self-hosted fonts: an @font-face per file, the first one is the page's font. */
  fonts?: NovaFontSpec[];
  customCss?: string;
  port?: number;
  projectRevision?: number;
  cancellationToken?: CancellationToken;
  entryFile?: string;
  /** The layout component of the route: the content goes into its default slot. */
  layout?: string;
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
   * Non-fatal problems that occurred while producing the output (e.g. an image
   * ladder that could not be generated because a codec is unavailable). The
   * build still succeeded, but the caller should surface these to the user
   * instead of silently dropping the affected asset.
   */
  warnings?: string[];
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

    const graphValidation = graph.validateGraph(entryComponentName, revision, options.cancellationToken);
    diagnostics.push(...graphValidation.diagnostics);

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
    const effectiveFonts = options.fonts || manifest.settings?.fonts;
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
      enableReactivity: entryState !== undefined || options.enableReactivity,
      state: entryState,
      loads: entryLoads,
      theme: effectiveTheme,
      themeTokens: effectiveTokens,
      fonts: effectiveFonts,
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
    // picker), but the exported app is a normal page.
    let htmlWithRoutes = html;
    if (hasRoutes && graph) {
      const templates: string[] = [];
      const routeLoads: Record<string, { loads: string[] }> = {};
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
        templates.push(`<template data-nova-route="${escapeHtml(route)}">${routeHtml}</template>`);
        routeLoads[route] = { loads: Object.values(built.loads) };
      }
      if (templates.length > 0) {
        const script = `<script>window.__nova_routes=${safeJsonForScript(routeLoads)};</script>`;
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
    };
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

    const graphValidation = graph.validateGraph(entryComponentName, revision, options.cancellationToken);
    diagnostics.push(...graphValidation.diagnostics);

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
    const effectiveFonts = options.fonts || manifest.settings?.fonts;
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
      enableReactivity: entryState !== undefined || options.enableReactivity || hasRoutes,
      state: entryState,
      loads: entryLoads,
      theme: effectiveTheme,
      themeTokens: effectiveTokens,
      fonts: effectiveFonts,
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
    // (and with it the fetched data) survives the navigation.
    let htmlWithRoutes = html;
    if (manifest.routes && typeof manifest.routes === "object" && graph) {
      const templates: string[] = [];
      const routeLoads: Record<string, { loads: string[] }> = {};
      for (const [route, file] of Object.entries(manifest.routes)) {
        if (typeof file !== "string" || file.length === 0) continue;
        const componentName = path.basename(file).replace(/\.nv$/i, "");
        const routeRoot = graph.getComponent(componentName)?.root;
        if (!routeRoot) continue;
        const routeAbs = path.resolve(projectDir, file);
        const routeState = ProjectPipeline.parseCache.get(routeAbs)?.parseResult.state;
        const built = initialStateOf(routeState);
        const routeHtml = await compiler.renderNodeAsync(
          routeRoot,
          (name: string) => graph.getComponent(name)?.root,
          0,
          options.cancellationToken,
          { visited: 0 },
          options.enableStudioBridge === true,
          built.state as Record<string, string | number | boolean>,
          undefined
        );
        templates.push(`<template data-nova-route="${escapeHtml(route)}">${routeHtml}</template>`);
        routeLoads[route] = { loads: Object.values(built.loads) };
      }
      if (templates.length > 0) {
        const script = `<script>window.__nova_routes=${safeJsonForScript(routeLoads)};</script>`;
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
    if (options.minify || options.optimizeAssets) {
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
    if (options.minify || options.optimizeAssets) {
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
    options: { minify?: boolean; optimizeAssets?: boolean; cancellationToken?: CancellationToken } = {}
  ): PipelineResult {
    const result = ProjectPipeline.runSync(projectDir, { cancellationToken: options.cancellationToken });
    if (!result.success || !result.html) {
      return result;
    }

    const targetOut = assertPathInside(projectDir, outDir, "Output directory");
    if (!fs.existsSync(targetOut)) {
      fs.mkdirSync(targetOut, { recursive: true });
    }

    let finalHtml = result.html;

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
            const newSrc = `assets/${hashedFileName}`;
            finalHtml = finalHtml.split(m[0]).join(` src="${newSrc}"`);
          }
        }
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

    return {
      ...result,
      html: finalHtml,
    };
  }

  public static async exportAsync(
    projectDir: string,
    outDir = "dist",
    options: { minify?: boolean; optimizeAssets?: boolean; cancellationToken?: CancellationToken } = {}
  ): Promise<PipelineResult> {
    const result = await ProjectPipeline.runAsync(projectDir, { cancellationToken: options.cancellationToken });
    if (!result.success || !result.html) {
      return result;
    }

    const targetOut = assertPathInside(projectDir, outDir, "Output directory");
    if (!fs.existsSync(targetOut)) {
      await fs.promises.mkdir(targetOut, { recursive: true });
    }

    let finalHtml = result.html;
    // Non-fatal problems, reported to the caller so a silently skipped asset
    // ladder never looks like a successful optimization.
    const buildWarnings: string[] = [];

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
            const newSrc = `assets/${hashedFileName}`;
            finalHtml = finalHtml.split(m[0]).join(` src="${newSrc}"`);
          }
        }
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

    return {
      ...result,
      html: finalHtml,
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
      height: calc(100vh - 48px);
      overflow: hidden;
    }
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
    <aside class="sidebar">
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
          <button class="palette-btn" draggable="true" ondragstart="startPaletteDrag(event, 'Svg')" ondragend="endDrag(event)" onclick="insertElement('Svg')">+ Svg</button>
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
          <button class="view-mode-btn active" id="btn-view-canvas" onclick="setViewMode('canvas', this)" title="Preview canvas only">Canvas</button>
          <button class="view-mode-btn" id="btn-view-split" onclick="setViewMode('split', this)" title="Side-by-side canvas & code editor (Ctrl+\)">Split View</button>
          <button class="view-mode-btn" id="btn-view-code" onclick="setViewMode('code', this)" title="Full in-studio code editor">Code Editor</button>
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

      <div id="studio-stage" class="stage-canvas">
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
    let currentTheme = 'dark';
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

    function startPaletteDrag(e, elementType) {
      activeDrag = { type: 'palette_insert', elementType };
      if (e && e.dataTransfer) {
        e.dataTransfer.setData('text/plain', elementType);
        e.dataTransfer.effectAllowed = 'copy';
      }
      if (previewFrame && previewFrame.contentWindow) {
        try {
          previewFrame.contentWindow.postMessage({ type: 'nova:parent_drag_start', drag: activeDrag }, '*');
        } catch {}
      }
    }

    function startNodeDrag(e, nodeId) {
      activeDrag = { type: 'node_move', nodeId };
      if (e && e.dataTransfer) {
        e.dataTransfer.setData('text/plain', nodeId);
        e.dataTransfer.effectAllowed = 'move';
      }
      if (previewFrame && previewFrame.contentWindow) {
        try {
          previewFrame.contentWindow.postMessage({ type: 'nova:parent_drag_start', drag: activeDrag }, '*');
        } catch {}
      }
    }

    function endDrag(e) {
      activeDrag = null;
      document.querySelectorAll('.tree-node').forEach(n => {
        n.classList.remove('dragging', 'drop-before', 'drop-after', 'drop-inside');
      });
      if (previewFrame && previewFrame.contentWindow) {
        try {
          previewFrame.contentWindow.postMessage({ type: 'nova:parent_drag_end' }, '*');
        } catch {}
      }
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

    // Blur-up placeholders in the preview (LQIP): every local image of the
    // preview asks the server for a tiny placeholder and shows it, on top of
    // the dominant colour, until the real image has loaded.
    const lqipSeen = new WeakSet();
    let lqipEnabled = true;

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

    let currentViewMode = 'canvas';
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
          if (previewFrame) previewFrame.src = previewFrame.src;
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
          if (previewFrame) previewFrame.src = previewFrame.src;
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
        currentFonts = Array.isArray(data.fonts) ? data.fonts : [];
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
        if (previewFrame && previewFrame.contentWindow) {
          try {
            previewFrame.contentWindow.postMessage({ type: 'nova:get_state' }, '*');
          } catch {}
        }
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
      if (previewFrame && previewFrame.contentWindow) {
        previewFrame.contentWindow.postMessage({ type: 'nova:highlight', id }, '*');
      }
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
      html += '<button type="button" class="btn ' + (currentTheme === 'dark' ? 'active' : '') + '" style="flex:1; padding:6px; ' + (currentTheme === 'dark' ? 'border-color:var(--accent); color:var(--accent); background:rgba(56,189,248,0.1);' : '') + '" onclick="currentTheme=\\'dark\\'; renderThemeInspector();">Dark Theme</button>';
      html += '<button type="button" class="btn ' + (currentTheme === 'light' ? 'active' : '') + '" style="flex:1; padding:6px; ' + (currentTheme === 'light' ? 'border-color:var(--accent); color:var(--accent); background:rgba(56,189,248,0.1);' : '') + '" onclick="currentTheme=\\'light\\'; renderThemeInspector();">Light Theme</button>';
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
      currentThemeTokens = {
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
          if (previewFrame) {
            previewFrame.src = previewFrame.src;
          }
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
      if (!anim || !previewFrame || !previewFrame.contentWindow) return;
      const doc = previewFrame.contentDocument;
      if (!doc) return;
      let styleEl = doc.getElementById('__nova_motion_scrub');
      if (!styleEl) {
        styleEl = doc.createElement('style');
        styleEl.id = '__nova_motion_scrub';
        doc.head.appendChild(styleEl);
      }
      const duration = typeof anim.duration === 'number' ? anim.duration : (parseFloat(anim.duration) || 0.3) * 1000;
      styleEl.textContent = motionPreviewCss() + ' [data-nova-id] { animation: ' + motionKeyframesName(anim.name) + ' ' + duration + 'ms ' + (anim.easing || 'ease') + ' both; animation-delay: -' + (percent / 100 * duration) + 'ms; animation-play-state: paused; }';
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
      if (previewFrame && previewFrame.contentWindow) {
        try {
          previewFrame.contentWindow.postMessage({
            type: 'nova:time_travel',
            state: targetSnapshot
          }, '*');
        } catch {}
      }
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
      if (previewFrame) {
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
      if (previewFrame && previewFrame.contentWindow) {
        try {
          previewFrame.contentWindow.postMessage({ type: 'nova:set_state', key, value: val }, '*');
        } catch (err) {
          console.error('Failed to dispatch nova:set_state to canvas:', err);
        }
      }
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
              themeTokens: tokens,
              fonts: fonts
            })
          });
          const data = await res.json();
          if (data.success) {
            currentThemeTokens = data.themeTokens || tokens;
            if (Array.isArray(data.fonts)) currentFonts = data.fonts;
            saveBtn.textContent = 'Saved';
            if (previewFrame) previewFrame.src = previewFrame.src;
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
        const es = new EventSource('/__nova_api/assets/watch');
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

    function detectPreviewOverflow() {
      const frame = document.getElementById('preview-frame');
      const badge = document.getElementById('overflow-badge');
      if (!frame || !badge) return;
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
      if (overX || overY) {
        badge.style.display = 'inline-flex';
        badge.textContent = 'Overflow ' + (overX ? 'X' : '') + (overY ? 'Y' : '');
      } else {
        badge.style.display = 'none';
      }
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
      } else if (e.data.type === 'nova:bridge_ready') {
        if (selectedId && previewFrame && previewFrame.contentWindow) {
          previewFrame.contentWindow.postMessage({ type: 'nova:highlight', id: selectedId }, '*');
        } else if (e.data.selectedId) {
          selectNode(e.data.selectedId);
        }
        if (previewFrame && previewFrame.contentWindow) {
          previewFrame.contentWindow.postMessage({ type: 'nova:get_state' }, '*');
        }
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
          const rect = previewFrame && previewFrame.getBoundingClientRect
            ? previewFrame.getBoundingClientRect()
            : { left: 0, top: 0 };
          showMediaMenu(e.data.id, rect.left + (Number(e.data.x) || 0), rect.top + (Number(e.data.y) || 0), e.data);
        }
      }
    });

    if (previewFrame) {
      previewFrame.addEventListener('load', () => {
        if (selectedId && previewFrame.contentWindow) {
          previewFrame.contentWindow.postMessage({ type: 'nova:highlight', id: selectedId }, '*');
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

    loadProject();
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
  settings?: { csp?: { connectSrc?: string[]; imgSrc?: string[]; mediaSrc?: string[]; fontSrc?: string[] } };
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
      default:
        directives.push(directive);
    }
  }
  return directives.join("; ");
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
  woff: "font/woff",
  woff2: "font/woff2",
  ttf: "font/ttf",
  otf: "font/otf",
};

/** Max size of a single asset upload via the Studio API (64 MB). */
const MAX_ASSET_UPLOAD_BYTES = 64 * 1024 * 1024;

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
  private lastInternalContent?: string;
  private lastInternalWriteTime?: number;
  /**
   * Per-file "agreed" source snapshot last known to be in sync between the
   * server and the in-Studio editor. Used as the common ancestor for
   * conflict detection (GAP-EDT-03).
   */
  private sourceSessions = new Map<string, { base: string; hash: string }>();
  private recoveryReport: RecoveryReport = { recovered: [], failed: [] };

  /** Report from crash-recovery reconciliation performed at startup. */
  public getRecoveryReport(): RecoveryReport {
    return this.recoveryReport;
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
    // against the capabilities the project approved.
    this.pluginHost = new PluginHost({
      projectDir,
      resolveCapability: options.resolveCapability ?? (() => false),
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
        // is not a browser request at all and stays allowed.
        if (isApiRoute && !isStudioRequest(req)) {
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
          res.writeHead(200, {
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "no-cache",
            // GAP-SEC-04: the Studio may not load anything from the network.
            "Content-Security-Policy": STUDIO_CSP,
            "X-Content-Type-Options": "nosniff",
            "Referrer-Policy": "same-origin",
            "X-Frame-Options": "SAMEORIGIN",
          });
          res.end(studioHtml);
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

        // Studio API: Document Operations (Visual Edits)
        if (parsedUrl === "/__nova_api/operation" && req.method === "POST") {
          try {
            const rawOp = (await readJsonBody(req)) as any;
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
              if (closed) return;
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

        // Studio API: import an asset (drag-drop / upload) — AST-01
        if (parsedUrl === "/__nova_api/assets/import" && req.method === "POST") {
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
          } catch (err: any) {
            res.writeHead(400, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
            res.end(JSON.stringify({ success: false, error: err?.message || String(err) }));
          }
          return;
        }

        // Studio API: remove an asset — AST-01
        if (parsedUrl === "/__nova_api/assets/remove" && req.method === "POST") {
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
          } catch (err: any) {
            res.writeHead(400, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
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
            const added = addFontToManifest(this.projectDir, downloaded.family, downloaded.source, [weight ?? 400]);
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
        if (parsedUrl === "/__nova_api/plugins" && req.method === "GET") {
          const names = Object.keys(this.manifest?.packages || {});
          const plugins = this.pluginHost
            ? this.pluginHost.discover(names).map((plugin) => ({
                name: plugin.name,
                declared: plugin.declared,
                apiVersion: plugin.apiVersion,
              }))
            : [];
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
          res.end(JSON.stringify({ success: true, plugins }));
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
            const names = Object.keys(this.manifest?.packages || {});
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
                res.end(staleHtml);
                return;
              }
              res.writeHead(503, { "Content-Type": "application/json; charset=utf-8", ...API_CORS_HEADERS });
              res.end(JSON.stringify({ success: false, error: err?.message || String(err) }));
              return;
            }

            if (result.success && result.html) {
              this.setLastGoodHtml(routeKey, result.html);
              res.writeHead(200, {
                "Content-Type": "text/html; charset=utf-8",
                "X-Nova-Status": "fresh",
                // GAP-SEC-04: the preview may not load anything from the
                // network, frame other pages or navigate the top window.
                "Content-Security-Policy": buildPreviewCsp(this.manifest),
                "X-Content-Type-Options": "nosniff",
                "Referrer-Policy": "same-origin",
              });
              res.end(result.html);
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
              res.end(staleHtml);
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
              res.end(staleHtml);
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
            themeTokens: this.manifest?.settings?.themeTokens,
            fonts: this.manifest?.settings?.fonts,
          });

          this.setLastGoodHtml(routeKey, html);
          res.writeHead(200, {
            "Content-Type": "text/html; charset=utf-8",
            "X-Nova-Status": "fresh",
          });
          res.end(html);
        } catch {
          const lastGood = this.getLastGoodHtml(routeKey);
          if (lastGood) {
            res.writeHead(200, {
              "Content-Type": "text/html; charset=utf-8",
              "X-Nova-Status": "stale-preview",
            ...previewHeadersFor(this.manifest),            });
            res.end(lastGood);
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
