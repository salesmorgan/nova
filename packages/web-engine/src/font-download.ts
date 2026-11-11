import * as fs from "node:fs";
import * as path from "node:path";
import { findNovaFontFamily, googleFontsCssUrl } from "./font-catalog.js";
import { readFontMetrics, type FontMetrics } from "./font-metrics.js";

/**
 * The font downloader.
 *
 * The file is fetched once and **self-hosted** in the project's assets, so
 * the page never calls out to a font CDN at runtime. The same code serves
 * the CLI (`nova fonts add`) and the Studio's design panel, so there is one
 * behaviour, not two.
 */

export interface FontDownloadResult {
  ok: boolean;
  /** The real family name, as the foundry spells it. */
  family: string;
  /** The project-relative path of the stored file. */
  source: string;
  /** The size of the file, in bytes. */
  bytes: number;
  /** The font's vertical metrics, for the no-layout-shift fallback. */
  metrics?: FontMetrics;
  error?: string;
}

export interface FontDownloadOptions {
  /** The family to fetch. */
  family: string;
  /** The weight to self-host. Defaults to the family's regular (400). */
  weight?: number;
  /** The project's root: the font lands in `<root>/assets/fonts`. */
  projectDir: string;
  /** Injected in the tests, so no test ever touches the network. */
  fetchImpl?: typeof fetch;
}

/** A file-safe name for a family: "Playfair Display" -> "playfair-display". */
export function fontSlug(family: string): string {
  return String(family || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/**
 * The woff2 URLs in a Google Fonts stylesheet.
 *
 * The stylesheet is CSS with one `@font-face` per weight and per style.
 */
export function parseFontFaceUrls(css: string): { url: string; weight: string; style: string }[] {
  const faces: { url: string; weight: string; style: string }[] = [];
  const blocks = css.split("@font-face").slice(1);
  for (const block of blocks) {
    const url = block.match(/url\((https:\/\/[^)]+\.woff2)\)/);
    if (!url) continue;
    const weight = block.match(/font-weight:\s*([0-9 ]+)/);
    const style = block.match(/font-style:\s*(\w+)/);
    faces.push({
      url: url[1],
      weight: weight ? weight[1].trim().split(/\s+/).pop() || "400" : "400",
      style: style ? style[1] : "normal",
    });
  }
  return faces;
}

/** The family name in a Google Fonts stylesheet. */
export function parseFontFamily(css: string): string {
  const match = css.match(/font-family:\s*'([^']+)'/);
  return match ? match[1] : "";
}

/** Download a family and store it in the project's assets. */
export async function downloadFontFile(
  options: FontDownloadOptions
): Promise<FontDownloadResult> {
  const family = String(options.family || "").trim();
  if (!family) {
    return { ok: false, family: "", source: "", bytes: 0, error: "A family name is required." };
  }
  const known = findNovaFontFamily(family);
  const weight = options.weight && options.weight > 0 ? options.weight : 400;
  const styles = known ? known.styles : (["normal"] as ("normal" | "italic")[]);

  const doFetch = options.fetchImpl ?? (globalThis.fetch as typeof fetch);
  const browserUa =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36";

  let css: string;
  try {
    const cssUrl = googleFontsCssUrl(known ? known.family : family, [weight], styles);
    const res = await doFetch(cssUrl, { headers: { "User-Agent": browserUa } });
    if (!res.ok) {
      return {
        ok: false,
        family,
        source: "",
        bytes: 0,
        error: `Could not fetch the font '${family}' (HTTP ${res.status}).`,
      };
    }
    css = await res.text();
  } catch (err: any) {
    return {
      ok: false,
      family,
      source: "",
      bytes: 0,
      error: `Could not fetch the font '${family}': ${err?.message || String(err)}`,
    };
  }

  const realFamily = parseFontFamily(css) || (known ? known.family : family);
  const faces = parseFontFaceUrls(css);
  const face = faces.find((f) => f.style === "normal" && f.weight === String(weight)) ?? faces[0];
  if (!face) {
    return {
      ok: false,
      family: realFamily,
      source: "",
      bytes: 0,
      error: `The font '${family}' was found, but it has no downloadable file.`,
    };
  }

  let bytes: Uint8Array;
  try {
    const res = await doFetch(face.url, { headers: { "User-Agent": browserUa } });
    if (!res.ok) {
      return {
        ok: false,
        family: realFamily,
        source: "",
        bytes: 0,
        error: `Could not download the font file (HTTP ${res.status}).`,
      };
    }
    bytes = new Uint8Array(await res.arrayBuffer());
  } catch (err: any) {
    return {
      ok: false,
      family: realFamily,
      source: "",
      bytes: 0,
      error: `Could not download the font file: ${err?.message || String(err)}`,
    };
  }
  if (bytes.byteLength === 0) {
    return { ok: false, family: realFamily, source: "", bytes: 0, error: "The downloaded font file was empty." };
  }

  // The font is self-hosted: the file lives in the project's assets.
  const assetsDir = path.join(options.projectDir, "assets", "fonts");
  fs.mkdirSync(assetsDir, { recursive: true });
  const fileName = `${fontSlug(realFamily)}-${weight}.woff2`;
  const storedPath = path.join(assetsDir, fileName);
  fs.writeFileSync(storedPath, bytes);

  // The metrics power the no-layout-shift fallback; they are read once,
  // here, and stored in the manifest (never parsed at serve time).
  const metrics = readFontMetrics(storedPath);

  return {
    ok: true,
    family: realFamily,
    source: `assets/fonts/${fileName}`,
    bytes: bytes.byteLength,
    metrics,
  };
}

/**
 * Point the manifest at a self-hosted font. The first font in the list is the
 * page's font.
 */
export function addFontToManifest(
  projectDir: string,
  family: string,
  source: string,
  weights: number[] = [400],
  metrics?: FontMetrics
): { ok: boolean; error?: string } {
  const manifestPath = path.join(projectDir, "nova.project.json");
  if (!fs.existsSync(manifestPath)) {
    return { ok: false, error: "No nova.project.json found." };
  }
  let manifest: any;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, "utf-8"));
  } catch (err: any) {
    return { ok: false, error: `Could not read the manifest: ${err?.message || String(err)}` };
  }
  manifest.settings = manifest.settings || {};
  const fonts = Array.isArray(manifest.settings.fonts) ? manifest.settings.fonts : [];
  const entry = { family, source, weights, style: "normal", display: "swap" };
  if (metrics) (entry as any).metrics = metrics;
  const existing = fonts.findIndex((font: any) => String(font?.family) === family);
  if (existing >= 0) fonts[existing] = { ...fonts[existing], ...entry };
  else fonts.push(entry);
  manifest.settings.fonts = fonts;
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n", "utf-8");
  return { ok: true };
}
