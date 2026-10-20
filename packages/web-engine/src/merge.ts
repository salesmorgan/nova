/**
 * @nova/web-engine — Source synchronization primitives (GAP-EDT-03)
 *
 * Pure, dependency-free helpers for conflict-safe source editing:
 *   - line diff (LCS)
 *   - three-way merge (base / ours / theirs) with conflict markers
 *   - external-change classification for the save decision
 *
 * These are deliberately UI-agnostic so they can be unit-tested headlessly and
 * reused by both the DevServer save path and the Studio editor.
 */

export interface MergeConflict {
  baseLines: string[];
  oursLines: string[];
  theirsLines: string[];
}

export interface MergeResult {
  clean: boolean;
  text: string;
  conflicts: MergeConflict[];
}

export type SourceSyncStatus =
  | "up-to-date"
  | "local-changes"
  | "incoming-changes"
  | "both-changed"
  | "deleted";

export type DiffOpType = "equal" | "insert" | "delete";

export interface DiffOp {
  type: DiffOpType;
  lines: string[];
}

const CONFLICT_OURS = "<<<<<<< OURS";
const CONFLICT_SEP = "=======";
const CONFLICT_THEIRS = ">>>>>>> THEIRS";

/** Beyond this many line comparisons we fall back to prefix/suffix matching. */
const MAX_LCS_CELLS = 4_000_000;

export function splitLines(text: string): string[] {
  return text.split("\n");
}

function arraysEqual(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * LCS alignment map: `map[i]` is the index in `b` matched to `a[i]`, or -1.
 * Falls back to common prefix/suffix matching for very large inputs.
 */
function lcsMap(a: string[], b: string[]): Int32Array {
  const n = a.length;
  const m = b.length;
  const map = new Int32Array(n).fill(-1);
  if (n === 0 || m === 0) return map;

  if (n * m > MAX_LCS_CELLS) {
    let p = 0;
    while (p < n && p < m && a[p] === b[p]) {
      map[p] = p;
      p++;
    }
    let s = 0;
    while (s < n - p && s < m - p && a[n - 1 - s] === b[m - 1 - s]) {
      map[n - 1 - s] = m - 1 - s;
      s++;
    }
    return map;
  }

  const w = m + 1;
  const dp = new Int32Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--) {
    const row = i * w;
    const next = (i + 1) * w;
    const ai = a[i];
    for (let j = m - 1; j >= 0; j--) {
      dp[row + j] =
        ai === b[j] ? dp[next + j + 1] + 1 : Math.max(dp[next + j], dp[row + j + 1]);
    }
  }

  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      map[i] = j;
      i++;
      j++;
    } else if (dp[(i + 1) * w + j] >= dp[i * w + j + 1]) {
      i++;
    } else {
      j++;
    }
  }
  return map;
}

interface Anchor {
  base: number;
  ours: number;
  theirs: number;
}

/**
 * Three-way merge of `ours` and `theirs` against common ancestor `base`.
 * Returns the merged text (with standard conflict markers when not clean) and
 * the list of conflicting regions.
 */
export function threeWayMerge(base: string, ours: string, theirs: string): MergeResult {
  const baseL = splitLines(base);
  const oursL = splitLines(ours);
  const theirsL = splitLines(theirs);

  const toOurs = lcsMap(baseL, oursL);
  const toTheirs = lcsMap(baseL, theirsL);

  const anchors: Anchor[] = [];
  for (let i = 0; i < baseL.length; i++) {
    if (toOurs[i] !== -1 && toTheirs[i] !== -1) {
      anchors.push({ base: i, ours: toOurs[i], theirs: toTheirs[i] });
    }
  }

  const conflicts: MergeConflict[] = [];
  const out: string[] = [];

  const pushSegment = (bs: number, be: number, os: number, oe: number, ts: number, te: number): void => {
    const baseSeg = baseL.slice(bs, be);
    const oursSeg = oursL.slice(os, oe);
    const theirsSeg = theirsL.slice(ts, te);
    if (baseSeg.length === 0 && oursSeg.length === 0 && theirsSeg.length === 0) return;

    if (arraysEqual(oursSeg, baseSeg)) {
      out.push(...theirsSeg);
    } else if (arraysEqual(theirsSeg, baseSeg)) {
      out.push(...oursSeg);
    } else if (arraysEqual(oursSeg, theirsSeg)) {
      out.push(...oursSeg);
    } else {
      conflicts.push({ baseLines: baseSeg, oursLines: oursSeg, theirsLines: theirsSeg });
      out.push(CONFLICT_OURS, ...oursSeg, CONFLICT_SEP, ...theirsSeg, CONFLICT_THEIRS);
    }
  };

  let bPrev = -1;
  let oPrev = -1;
  let tPrev = -1;
  for (const anchor of anchors) {
    pushSegment(bPrev + 1, anchor.base, oPrev + 1, anchor.ours, tPrev + 1, anchor.theirs);
    out.push(baseL[anchor.base]);
    bPrev = anchor.base;
    oPrev = anchor.ours;
    tPrev = anchor.theirs;
  }
  pushSegment(bPrev + 1, baseL.length, oPrev + 1, oursL.length, tPrev + 1, theirsL.length);

  return { clean: conflicts.length === 0, text: out.join("\n"), conflicts };
}

/** Classify how `ours` and `theirs` diverged from the common ancestor `base`. */
export function classifyEdit(base: string, ours: string, theirs: string | undefined): SourceSyncStatus {
  if (theirs === undefined) {
    return ours === base ? "deleted" : "both-changed";
  }
  const oursChanged = ours !== base;
  const theirsChanged = theirs !== base;
  if (oursChanged && theirsChanged) return "both-changed";
  if (oursChanged) return "local-changes";
  if (theirsChanged) return "incoming-changes";
  return "up-to-date";
}

/**
 * Line-level diff of `text` against `base`. Consecutive lines of the same kind
 * are coalesced into one op. Used for review previews in the Studio.
 */
export function diffLines(base: string, text: string): DiffOp[] {
  const a = splitLines(base);
  const b = splitLines(text);
  const map = lcsMap(a, b);
  const ops: DiffOp[] = [];

  const push = (type: DiffOpType, line: string): void => {
    const last = ops[ops.length - 1];
    if (last && last.type === type) last.lines.push(line);
    else ops.push({ type, lines: [line] });
  };

  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      push("equal", a[i]);
      i++;
      j++;
    } else if (map[i] === -1) {
      push("delete", a[i]);
      i++;
    } else if (map[i] > j) {
      push("insert", b[j]);
      j++;
    } else {
      push("delete", a[i]);
      i++;
    }
  }
  while (i < a.length) push("delete", a[i++]);
  while (j < b.length) push("insert", b[j++]);
  return ops;
}
