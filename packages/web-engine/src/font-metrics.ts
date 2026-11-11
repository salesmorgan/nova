import * as fs from "node:fs";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const fontkit = require("fontkit") as {
  openSync: (path: string) => {
    unitsPerEm: number;
    ascent: number;
    descent: number;
    lineGap: number;
    capHeight: number;
  };
};

/**
 * The metrics-based font fallback (F-40 / FRONTEND_ROADMAP "Fonts").
 *
 * A self-hosted web font renders *after* it downloads, so the page first
 * paints with the fallback stack — and when the real font swaps in, the
 * line heights change and the page jumps. The fix is a metric-adjusted
 * fallback `@font-face`: a local system font whose `size-adjust` and the
 * ascent/descent/line-gap overrides are tuned to the real font's metrics,
 * so the fallback occupies exactly the space the real font will.
 *
 * The metrics are read once (at `nova fonts add` time) and stored in the
 * manifest, so neither server ever parses font files at serve time.
 */

export interface FontMetrics {
  /** The font's em square (units per em). */
  unitsPerEm: number;
  /** The ascender, in font units (positive up). */
  ascent: number;
  /** The descender, in font units (negative down). */
  descent: number;
  /** The line gap, in font units. */
  lineGap: number;
  /** The cap height, in font units. */
  capHeight: number;
}

/** The system font each family category falls back to, with its metrics. */
export const FALLBACK_BASELINE: Record<
  string,
  { family: string; unitsPerEm: number; ascent: number; descent: number; lineGap: number; capHeight: number }
> = {
  // Published Arial metrics (the standard reference baseline).
  "sans-serif": { family: "Arial", unitsPerEm: 2048, ascent: 1854, descent: -434, lineGap: 67, capHeight: 1467 },
  display: { family: "Arial", unitsPerEm: 2048, ascent: 1854, descent: -434, lineGap: 67, capHeight: 1467 },
  handwriting: { family: "Arial", unitsPerEm: 2048, ascent: 1854, descent: -434, lineGap: 67, capHeight: 1467 },
  // Published Times New Roman metrics.
  serif: { family: "Times New Roman", unitsPerEm: 2048, ascent: 1825, descent: -443, lineGap: 87, capHeight: 1462 },
  // Published Courier New metrics.
  monospace: { family: "Courier New", unitsPerEm: 2048, ascent: 1705, descent: -615, lineGap: 0, capHeight: 1309 },
};

/** Reads the metrics of a font file (TTF/OTF/WOFF/WOFF2). */
export function readFontMetrics(filePath: string): FontMetrics | undefined {
  try {
    const font = fontkit.openSync(filePath);
    if (!font) return undefined;
    const { unitsPerEm, ascent, descent, lineGap, capHeight } = font;
    if (
      !Number.isFinite(unitsPerEm) || unitsPerEm <= 0 ||
      !Number.isFinite(ascent) || !Number.isFinite(descent) ||
      !Number.isFinite(lineGap) || !Number.isFinite(capHeight)
    ) {
      return undefined;
    }
    return { unitsPerEm, ascent, descent, lineGap, capHeight };
  } catch {
    return undefined;
  }
}

/**
 * The metric-adjusted fallback `@font-face` for one family, or "" when the
 * metrics are missing. The fallback's name is `<family> Nova Fallback`, so
 * the page's stack can name both without a collision.
 */
export function metricFallbackCss(
  family: string,
  category: string | undefined,
  metrics: FontMetrics | undefined
): string {
  if (!metrics) return "";
  const base =
    FALLBACK_BASELINE[category || "sans-serif"] ||
    FALLBACK_BASELINE["sans-serif"];
  // The scale factor that makes the fallback's cap height match the real
  // font's (relative to each font's em square).
  const sizeAdjust =
    metrics.capHeight / metrics.unitsPerEm / (base.capHeight / base.unitsPerEm);
  if (!Number.isFinite(sizeAdjust) || sizeAdjust <= 0 || sizeAdjust > 20) return "";
  const round = (n: number) => Math.round(n * 10000) / 10000;
  const toPct = (units: number) => round((units / metrics.unitsPerEm / sizeAdjust) * 100);
  const adjustments =
    [
      `size-adjust: ${round(sizeAdjust * 100)}%;`,
      `ascent-override: ${toPct(metrics.ascent)}%;`,
      `descent-override: ${toPct(-metrics.descent)}%;`,
      `line-gap-override: ${toPct(metrics.lineGap)}%;`,
    ].join(" ");
  return (
    `@font-face { font-family: "${family} Nova Fallback"; ` +
    `src: local("${base.family}"); ${adjustments} font-display: swap; }`
  );
}

/**
 * The page's font stack for a family list: each family with metrics is
 * immediately followed by its metric-adjusted fallback, so the swap never
 * reflows the page.
 */
export function fontStackWithFallback(families: string[], hasMetrics: Set<string>): string {
  const parts: string[] = [];
  for (const family of families) {
    parts.push(`"${family}"`);
    if (hasMetrics.has(family)) parts.push(`"${family} Nova Fallback"`);
  }
  return parts.join(", ");
}
