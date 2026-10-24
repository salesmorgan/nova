import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

/**
 * AST-01 — the Nova asset manager.
 *
 * A fast, dependency-free index over a project's `assets/` directory: every file
 * gets a content hash and a reference count derived from the project's `.nv`
 * sources, so the CLI (`nova assets`), the Studio panel, and the media pipeline
 * can all answer the same questions: what is used, what is unused, what is a
 * duplicate, and is it safe to delete.
 */

export type AssetKind = "image" | "video" | "audio" | "font" | "model" | "other";

const KIND_BY_EXTENSION: Record<string, AssetKind> = {
  png: "image",
  jpg: "image",
  jpeg: "image",
  gif: "image",
  webp: "image",
  avif: "image",
  svg: "image",
  bmp: "image",
  ico: "image",
  tiff: "image",
  tif: "image",
  mp4: "video",
  webm: "video",
  mov: "video",
  mkv: "video",
  avi: "video",
  m4v: "video",
  mp3: "audio",
  wav: "audio",
  ogg: "audio",
  oga: "audio",
  flac: "audio",
  aac: "audio",
  m4a: "audio",
  woff: "font",
  woff2: "font",
  ttf: "font",
  otf: "font",
  eot: "font",
  // 3D models (F-56): glTF is the interchange format of the web.
  glb: "model",
  gltf: "model",
  ktx2: "model",
};

const DEFAULT_ASSETS_DIR = "assets";
const DEFAULT_SOURCE_EXTENSIONS = [".nv"];

export function assetKindForExtension(extension: string): AssetKind {
  const normalized = extension.replace(/^\./, "").toLowerCase();
  return KIND_BY_EXTENSION[normalized] ?? "other";
}

export interface AssetRecord {
  /** Project-relative POSIX path, e.g. `assets/media/hero.jpg`. */
  path: string;
  /** Lowercase extension without the dot, e.g. `jpg`. */
  ext: string;
  kind: AssetKind;
  /** Size in bytes. */
  size: number;
  /** Lowercase hex SHA-256 of the file contents. */
  hash: string;
  /** Project-relative POSIX paths of source files that reference this asset. */
  referencedBy: string[];
  /** True when at least one source file references the asset. */
  used: boolean;
}

export interface AssetIndex {
  /** Absolute project root. */
  root: string;
  /** Project-relative POSIX path of the assets directory. */
  assetsDir: string;
  assets: AssetRecord[];
  /** Number of `.nv` source files scanned for references. */
  scannedSources: number;
  generatedAt: number;
}

export interface ScanOptions {
  /** Assets directory, relative to the project root. Default `assets`. */
  assetsDir?: string;
  /** Source file extensions to scan for references. Default `[".nv"]`. */
  sourceExtensions?: string[];
  /** Clock override (tests). */
  now?: () => number;
}

export interface WatchAssetsOptions extends ScanOptions {
  /** Debounce window in milliseconds. Default 300ms. */
  debounceMs?: number;
  /** Called when the initial scan completes. */
  onInitial?: (index: AssetIndex) => void;
  /** Called on each change after debouncing. */
  onChange?: (index: AssetIndex) => void;
  /** Called if an error occurs. */
  onError?: (error: Error) => void;
}

export interface AssetWatcher {
  /** Stop watching and release resources. */
  close(): void;
  /** The most recent index (after initial scan or last change). */
  readonly index: AssetIndex | null;
}

export interface ImportAssetOptions {
  /** Assets directory, relative to the project root. Default `assets`. */
  assetsDir?: string;
  /** Optional subdirectory under the assets directory, e.g. `media`. */
  subdir?: string;
}

export interface ImportAssetResult {
  created: boolean;
  /** Project-relative POSIX path of the stored asset. */
  path: string;
  /** Absolute path of the stored asset. */
  absolutePath: string;
  /** Content hash of the stored bytes. */
  hash: string;
  record: AssetRecord;
}

export interface RemoveAssetResult {
  removed: boolean;
  /** Source files that still reference the asset (when removal was refused). */
  referencedBy: string[];
}

/** Convert an OS path to POSIX (forward slashes). */
export function toPosix(value: string): string {
  return value.split(path.sep).join("/");
}

function isInside(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  if (rel === "") return true;
  if (path.isAbsolute(rel)) return false;
  return rel !== ".." && !rel.startsWith(`..${path.sep}`);
}

/** Resolve `target` and assert it stays within `root`. */
export function assertInsideRoot(root: string, target: string): string {
  const resolvedRoot = path.resolve(root);
  const resolvedTarget = path.resolve(target);
  if (!isInside(resolvedRoot, resolvedTarget)) {
    throw new Error(`Asset path escapes project root: ${target}`);
  }
  return resolvedTarget;
}

function walkFiles(dir: string): string[] {
  const out: string[] = [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkFiles(abs));
    } else if (entry.isFile()) {
      out.push(abs);
    }
  }
  return out;
}

export function hashBytes(bytes: Uint8Array): string {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

export function hashFile(filePath: string): string {
  const hash = crypto.createHash("sha256");
  const fd = fs.openSync(filePath, "r");
  try {
    const buffer = Buffer.allocUnsafe(1 << 16);
    let read = 0;
    while ((read = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) {
      hash.update(buffer.subarray(0, read));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest("hex");
}

/** Strip directory components and unsafe characters from a file name. */
export function sanitizeFileName(fileName: string): string {
  const base = fileName.split(/[\\/]/).pop() ?? fileName;
  const cleaned = base.replace(/[\u0000-\u001f<>:"|?*]/g, "_").replace(/^\.+/, "").trim();
  // Windows canonicalizes trailing dots/spaces away (aliasing + dedupe collisions)
  // and ignores the extension for reserved device names.
  const withoutTrailing = cleaned.replace(/[. ]+$/g, "");
  const reserved = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(withoutTrailing);
  const finalName = reserved ? `_${withoutTrailing}` : withoutTrailing;
  return finalName.length > 0 ? finalName : "asset";
}

function withSuffix(fileName: string, suffix: number): string {
  const ext = path.extname(fileName);
  const stem = ext ? fileName.slice(0, -ext.length) : fileName;
  return `${stem}-${suffix}${ext}`;
}

/** Best-effort atomic write: temp file in the same directory, then rename. */
export function atomicWriteFileSync(filePath: string, bytes: Uint8Array): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const temp = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${Date.now()}.tmp`);
  try {
    fs.writeFileSync(temp, bytes);
    fs.renameSync(temp, filePath);
  } catch (error) {
    try {
      fs.rmSync(temp, { force: true });
    } catch {
      /* ignore cleanup failures */
    }
    throw error;
  }
}

function makeRecord(root: string, absolutePath: string): AssetRecord {
  const stat = fs.statSync(absolutePath);
  const ext = path.extname(absolutePath).replace(/^\./, "").toLowerCase();
  return {
    path: toPosix(path.relative(root, absolutePath)),
    ext,
    kind: assetKindForExtension(ext),
    size: stat.size,
    hash: hashFile(absolutePath),
    referencedBy: [],
    used: false,
  };
}

/**
 * Scan a project's assets directory and cross-reference it against source files.
 *
 * Reference detection is conservative: an asset counts as used if any source file
 * contains its project-relative path or its base name. This can over-report usage
 * (marking a truly-unused file as used), but never under-reports, so the
 * safe-delete guidance is never wrong in the dangerous direction.
 */
export function scanAssets(projectDir: string, options: ScanOptions = {}): AssetIndex {
  const root = path.resolve(projectDir);
  const assetsDir = toPosix(options.assetsDir ?? DEFAULT_ASSETS_DIR).replace(/^\/+|\/+$/g, "");
  const assetsAbs = path.join(root, assetsDir);
  const sourceExtensions = (options.sourceExtensions ?? DEFAULT_SOURCE_EXTENSIONS).map((ext) =>
    ext.startsWith(".") ? ext.toLowerCase() : `.${ext.toLowerCase()}`
  );

  const assets: AssetRecord[] = [];
  if (fs.existsSync(assetsAbs)) {
    for (const abs of walkFiles(assetsAbs)) {
      assets.push(makeRecord(root, abs));
    }
  }

  const sources = walkFiles(root).filter((abs) => {
    if (isInside(assetsAbs, abs)) return false;
    return sourceExtensions.includes(path.extname(abs).toLowerCase());
  });

  const sourceTexts = sources.map((abs) => ({
    rel: toPosix(path.relative(root, abs)),
    text: fs.readFileSync(abs, "utf8"),
  }));

  for (const asset of assets) {
    const base = path.posix.basename(asset.path);
    for (const source of sourceTexts) {
      if (source.text.includes(asset.path) || source.text.includes(base)) {
        asset.referencedBy.push(source.rel);
      }
    }
    asset.used = asset.referencedBy.length > 0;
  }

  assets.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  return {
    root,
    assetsDir,
    assets,
    scannedSources: sources.length,
    generatedAt: (options.now ?? Date.now)(),
  };
}

/**
 * Watch the assets directory for changes and re-scan with debouncing.
 * Returns a watcher that can be closed to stop watching.
 */
export function watchAssets(projectDir: string, options: WatchAssetsOptions = {}): AssetWatcher {
  const chokidar = require("chokidar") as typeof import("chokidar");
  const root = path.resolve(projectDir);
  const assetsDir = toPosix(options.assetsDir ?? DEFAULT_ASSETS_DIR).replace(/^\/+|\/+$/g, "");
  const assetsAbs = path.join(root, assetsDir);
  const debounceMs = options.debounceMs ?? 300;

  let currentIndex: AssetIndex | null = null;
  let debounceTimer: NodeJS.Timeout | null = null;
  let closed = false;

  const runScan = () => {
    if (closed) return;
    try {
      const index = scanAssets(projectDir, options);
      currentIndex = index;
      if (options.onChange) options.onChange(index);
    } catch (err) {
      if (options.onError) options.onError(err as Error);
    }
  };

  const debouncedScan = () => {
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(runScan, debounceMs);
  };

  // Initial scan
  try {
    const initial = scanAssets(projectDir, options);
    currentIndex = initial;
    if (options.onInitial) options.onInitial(initial);
  } catch (err) {
    if (options.onError) options.onError(err as Error);
  }

  // Watch the assets directory **and** the project sources: a source edit can
  // change an asset's referenced/unused state, so the index must be refreshed
  // for those too — otherwise the panel shows stale "used" badges forever.
  const sourceExtensions = (options.sourceExtensions ?? DEFAULT_SOURCE_EXTENSIONS).map((ext) =>
    ext.startsWith(".") ? ext.toLowerCase() : `.${ext.toLowerCase()}`
  );
  // Globs must use POSIX separators: chokidar matches them with micromatch,
  // which does not understand Windows backslashes.
  const sourceGlobs = sourceExtensions.map((ext) => toPosix(path.join(root, "**", `*${ext}`)));

  const watcher = chokidar.watch([assetsAbs, ...sourceGlobs], {
    ignoreInitial: true,
    persistent: true,
    awaitWriteFinish: { stabilityThreshold: 50, pollInterval: 10 },
    usePolling: true,
    interval: 100,
    ignored: (candidate: string) => {
      const rel = toPosix(path.relative(root, candidate));
      if (rel.startsWith("..")) return true;
      // Never watch inside the assets directory twice (it is watched already)
      // and never descend into heavy build/cache folders.
      if (rel.split("/").some((part) => part === "node_modules" || part === ".git" || part === ".nova")) {
        return true;
      }
      return false;
    },
  });

  watcher.on("add", debouncedScan);
  watcher.on("change", debouncedScan);
  watcher.on("unlink", debouncedScan);
  watcher.on("addDir", debouncedScan);
  watcher.on("unlinkDir", debouncedScan);

  return {
    get index(): AssetIndex | null {
      return currentIndex;
    },
    close(): void {
      closed = true;
      currentIndex = null;
      if (debounceTimer) clearTimeout(debounceTimer);
      watcher.close();
    },
  };
}

export function findUnusedAssets(index: AssetIndex): AssetRecord[] {
  return index.assets.filter((asset) => !asset.used);
}

export function findDuplicates(index: AssetIndex): Map<string, AssetRecord[]> {
  const byHash = new Map<string, AssetRecord[]>();
  for (const asset of index.assets) {
    const bucket = byHash.get(asset.hash);
    if (bucket) bucket.push(asset);
    else byHash.set(asset.hash, [asset]);
  }
  const duplicates = new Map<string, AssetRecord[]>();
  for (const [hash, group] of byHash) {
    if (group.length > 1) duplicates.set(hash, group);
  }
  return duplicates;
}

/**
 * Store `bytes` under the assets directory, de-duplicating by content:
 * if a file with the same name and identical contents exists it is reused,
 * otherwise a numeric suffix is appended.
 */
export interface ImportAssetSetOptions {
  /** Assets directory, relative to the project root. Default `assets`. */
  assetsDir?: string;
  /** Optional subdirectory under the assets directory, e.g. `video`. */
  subdir?: string;
}

export interface ImportAssetSetResult {
  /** Project-relative POSIX path of the directory the files were stored in. */
  path: string;
  /** Absolute path of that directory. */
  absolutePath: string;
  /** The stored files, keyed by their path relative to the directory. */
  files: Record<string, string>;
  /** The total number of bytes stored. */
  bytes: number;
}

/**
 * Store a **set** of files as one asset directory.
 *
 * Adaptive streaming (HLS/DASH) produces a tree - a master playlist, one
 * playlist per rendition, the init segments and the media segments - and the
 * playlists refer to the other files **by name**. The structure therefore has
 * to be preserved exactly, which is why these files are stored together
 * instead of as individual assets.
 *
 * Every path is validated: it must stay inside the target directory, so a
 * malicious or broken file name cannot write outside the project.
 */
export function importAssetSet(
  projectDir: string,
  directoryName: string,
  files: Record<string, Uint8Array>,
  options: ImportAssetSetOptions = {}
): ImportAssetSetResult {
  const root = path.resolve(projectDir);
  const assetsDir = toPosix(options.assetsDir ?? DEFAULT_ASSETS_DIR).replace(/^\/+|\/+$/g, "");
  const subdir = options.subdir ? toPosix(options.subdir).replace(/^\/+|\/+$/g, "") : "";
  const assetsRoot = assertInsideRoot(root, path.join(root, assetsDir));
  const dirAbs = assertInsideRoot(assetsRoot, path.join(assetsRoot, subdir));
  const safeName = sanitizeFileName(directoryName);
  const targetDir = assertInsideRoot(dirAbs, path.join(dirAbs, safeName));

  const stored: Record<string, string> = {};
  let total = 0;

  for (const [relative, bytes] of Object.entries(files)) {
    // The relative path must stay inside the directory: no "..", no absolute
    // paths, no drive letters.
    const normalized = toPosix(relative);
    if (normalized.length === 0) continue;
    if (normalized.startsWith("/") || /^[A-Za-z]:/.test(normalized)) {
      throw new Error(`Refusing to store '${relative}': the path must be relative.`);
    }
    if (normalized.split("/").some((part) => part === "" || part === "." || part === "..")) {
      throw new Error(`Refusing to store '${relative}': the path escapes the asset directory.`);
    }
    const segments = normalized.split("/").map((part) => sanitizeFileName(part));
    const abs = assertInsideRoot(targetDir, path.join(targetDir, ...segments));
    atomicWriteFileSync(abs, bytes);
    stored[normalized] = toPosix(path.relative(targetDir, abs));
    total += bytes.byteLength;
  }

  fs.mkdirSync(targetDir, { recursive: true });
  return {
    path: toPosix(path.relative(root, targetDir)),
    absolutePath: targetDir,
    files: stored,
    bytes: total,
  };
}

export function importAsset(
  projectDir: string,
  fileName: string,
  bytes: Uint8Array,
  options: ImportAssetOptions = {}
): ImportAssetResult {
  const root = path.resolve(projectDir);
  const assetsDir = toPosix(options.assetsDir ?? DEFAULT_ASSETS_DIR).replace(/^\/+|\/+$/g, "");
  const subdir = options.subdir ? toPosix(options.subdir).replace(/^\/+|\/+$/g, "") : "";
  // The assets directory itself must live inside the project, and the subdir
  // must live inside the assets directory — otherwise "subdir: ../x" would
  // write outside `assets/`.
  const assetsRoot = assertInsideRoot(root, path.join(root, assetsDir));
  const dirAbs = assertInsideRoot(assetsRoot, path.join(assetsRoot, subdir));
  fs.mkdirSync(dirAbs, { recursive: true });

  const safeName = sanitizeFileName(fileName);
  const hash = hashBytes(bytes);

  let candidate = safeName;
  let counter = 0;
  while (true) {
    const abs = path.join(dirAbs, candidate);
    if (!fs.existsSync(abs)) {
      atomicWriteFileSync(abs, bytes);
      return {
        created: true,
        path: toPosix(path.relative(root, abs)),
        absolutePath: abs,
        hash,
        record: makeRecord(root, abs),
      };
    }
    if (hashFile(abs) === hash) {
      return {
        created: false,
        path: toPosix(path.relative(root, abs)),
        absolutePath: abs,
        hash,
        record: makeRecord(root, abs),
      };
    }
    counter += 1;
    candidate = withSuffix(safeName, counter);
  }
}

/**
 * Delete an asset. Unless `force` is set, removal is refused when the current
 * project still references the file, and the referencing sources are returned.
 */
export function removeAsset(
  projectDir: string,
  assetPath: string,
  options: ScanOptions & { force?: boolean } = {}
): RemoveAssetResult {
  const root = path.resolve(projectDir);
  const assetsDir = toPosix(options.assetsDir ?? DEFAULT_ASSETS_DIR).replace(/^\/+|\/+$/g, "");
  const assetsRoot = path.resolve(root, assetsDir);
  const abs = assertInsideRoot(root, path.join(root, assetPath));
  if (!fs.existsSync(abs)) {
    return { removed: false, referencedBy: [] };
  }
  // Refuse directories (including the assets root itself, e.g. assetPath === "")
  // so rmSync can never take out a folder wholesale.
  if (!fs.lstatSync(abs).isFile()) {
    return { removed: false, referencedBy: [] };
  }
  // Only files *inside the assets directory* are assets. Without this check a
  // path like "package.json" would delete a project file.
  if (!isInside(assetsRoot, abs) || abs === assetsRoot) {
    return { removed: false, referencedBy: [] };
  }

  if (!options.force) {
    const index = scanAssets(root, options);
    const target = toPosix(path.relative(root, abs));
    const record = index.assets.find((asset) => asset.path === target);
    if (record && record.referencedBy.length > 0) {
      return { removed: false, referencedBy: record.referencedBy };
    }
  }

  fs.rmSync(abs, { force: true });
  return { removed: true, referencedBy: [] };
}

/** Resolve a project-relative asset path to an absolute path (guarded). */
export function resolveAssetPath(projectDir: string, assetPath: string): string {
  const root = path.resolve(projectDir);
  return assertInsideRoot(root, path.join(root, assetPath));
}

// ---------------------------------------------------------------------------
// F-56: the 3D model pipeline. Nova does not need to *understand* a model —
// the file's magic bytes are validated and the bytes are stored hash-addressed
// like every other asset. The heavy transcodes (Draco, KTX2) stay tooling.
// ---------------------------------------------------------------------------

/** The file's format identified by its magic bytes. */
export type Model3dFormat = "glb" | "gltf-json" | "ktx2" | "unknown";

export interface Model3dAnalysis {
  /** The format identified by the magic bytes. */
  format: Model3dFormat;
  /** File size in bytes. */
  bytes: number;
  /** glTF container stitches: the version + the embedded JSON length (GLB). */
  version?: number;
  /** The scene JSON's declared asset version ("2.0" for glTF 2). */
  assetVersion?: string;
  /** True when the magic bytes identify the container. */
  recognized: boolean;
}

function readAscii(bytes: Uint8Array, offset: number, length: number): string {
  let out = "";
  for (let i = 0; i < length && offset + i < bytes.length; i++) {
    out += String.fromCharCode(bytes[offset + i]);
  }
  return out;
}

function readUint32(bytes: Uint8Array, offset: number): number {
  return bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16) | (bytes[offset + 3] << 24);
}

/**
 * Identify a 3D file by its magic bytes: GLB ("glTF", version 2, JSON chunk
 * length), a `.gltf` JSON document ("asset":{"version":"2.x"}), or KTX 2.0.
 */
export function analyze3dFile(bytes: Uint8Array): Model3dAnalysis {
  const analysis: Model3dAnalysis = {
    format: "unknown",
    bytes: bytes.byteLength,
    recognized: false,
  };
  const magic = readAscii(bytes, 0, 4);
  if (magic === "glTF") {
    // GLB: 12-byte header (magic, version, total length) + chunks.
    const version = readUint32(bytes, 4);
    analysis.format = "glb";
    analysis.version = version;
    analysis.recognized = true;
    if (bytes.length >= 20) {
      const jsonLength = readUint32(bytes, 12);
      const json = readAscii(bytes, 20, jsonLength);
      try {
        const parsed = JSON.parse(json.slice(0, Math.min(json.length, jsonLength))) as { asset?: { version?: string } };
        analysis.assetVersion = parsed.asset?.version;
      } catch {
        // The JSON chunk is only parsed for the report; a broken chunk stays valid at the container level.
      }
    }
    return analysis;
  }
  if (readAscii(bytes, 1, 6) === "KTX 20") {
    // KTX 2.0: 0xAB 'K' 'T' 'X' ' ' '2' '0' 0xBB...
    analysis.format = "ktx2";
    analysis.recognized = true;
    return analysis;
  }
  const head = Buffer.from(bytes.slice(0, Math.min(bytes.length, 2048))).toString("utf8");
  if (head.trimStart().startsWith("{") && /"asset"\s*:\s*\{/.test(head) && /"version"\s*:\s*"2/.test(head)) {
    analysis.format = "gltf-json";
    analysis.assetVersion = "2.0";
    analysis.recognized = true;
  }
  return analysis;
}
