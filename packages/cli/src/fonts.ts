import * as fs from "node:fs";
import * as path from "node:path";
import { novaFontCatalog, findNovaFontFamily, googleFontsCssUrl } from "@nova/web-engine";

/**
 * The font commands (F-40).
 *
 * `nova fonts list` shows the catalog with the real family names.
 * `nova fonts add <family>` downloads the family and **self-hosts** it: the
 * file lands in the project's assets and the manifest points at it, so the
 * page never calls out to a font CDN at runtime.
 */

export interface FontsListResult {
  ok: boolean;
  output: string;
  exitCode: number;
}

export interface FontAddResult {
  ok: boolean;
  output: string;
  exitCode: number;
  error?: string;
}

const MANIFEST = "nova.project.json";

function readManifest(cwd: string): any {
  const manifestPath = path.join(cwd, MANIFEST);
  if (!fs.existsSync(manifestPath)) return null;
  try {
    return JSON.parse(fs.readFileSync(manifestPath, "utf-8"));
  } catch {
    return null;
  }
}

/** A file-safe name for a family: "Playfair Display" -> "playfair-display". */
export function fontSlug(family: string): string {
  return String(family || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/** `nova fonts list` */
export function fontsListResult(cwd: string, options: { json?: boolean } = {}): FontsListResult {
  const manifest = readManifest(cwd);
  const installed = new Set<string>(
    Array.isArray(manifest?.settings?.fonts)
      ? manifest.settings.fonts.map((font: any) => String(font?.family || ""))
      : []
  );
  const catalog = novaFontCatalog();

  if (options.json) {
    return {
      ok: true,
      exitCode: 0,
      output: JSON.stringify(
        {
          families: catalog.map((font) => ({ ...font, installed: installed.has(font.family) })),
        },
        null,
        2
      ),
    };
  }

  const lines: string[] = [];
  const byCategory = new Map<string, typeof catalog>();
  for (const font of catalog) {
    const list = byCategory.get(font.category) ?? [];
    list.push(font);
    byCategory.set(font.category, list);
  }
  for (const category of ["sans-serif", "serif", "display", "handwriting", "monospace"]) {
    const list = byCategory.get(category);
    if (!list || list.length === 0) continue;
    lines.push(`${category}:`);
    for (const font of list) {
      const mark = installed.has(font.family) ? "*" : " ";
      lines.push(`  ${mark} ${font.family}`);
    }
    lines.push("");
  }
  lines.push("* = already in this project. Add one with: nova fonts add \"<family>\"");
  return { ok: true, exitCode: 0, output: lines.join("\n").trimEnd() };
}

/**
 * The woff2 URLs in a Google Fonts stylesheet.
 *
 * The stylesheet is CSS with one `@font-face` per weight and per style; the
 * `latin` subset is the one a product page wants.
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

export interface FontAddOptions {
  family: string;
  /** The weight to self-host. Defaults to the family's regular (400). */
  weight?: number;
  json?: boolean;
  /** Injected in the tests, so no test ever touches the network. */
  fetchImpl?: typeof fetch;
}

/** `nova fonts add <family>` */
export async function fontAddResult(
  cwd: string,
  options: FontAddOptions
): Promise<FontAddResult> {
  const family = String(options.family || "").trim();
  if (!family) {
    return { ok: false, exitCode: 2, output: "", error: "'nova fonts add' requires a family name." };
  }
  const manifest = readManifest(cwd);
  if (!manifest) {
    return {
      ok: false,
      exitCode: 2,
      output: "",
      error: `No ${MANIFEST} found. Run this inside a Nova project.`,
    };
  }

  const known = findNovaFontFamily(family);
  const weights = known ? known.weights : [400];
  const weight = options.weight && options.weight > 0 ? options.weight : 400;
  const styles = known ? known.styles : ["normal" as const];

  const doFetch = options.fetchImpl ?? (globalThis.fetch as typeof fetch);
  let css: string;
  try {
    const cssUrl = googleFontsCssUrl(known ? known.family : family, [weight], styles as any);
    const res = await doFetch(cssUrl, {
      headers: {
        // A modern UA, so the API answers with woff2 rather than ttf.
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36",
      },
    });
    if (!res.ok) {
      return {
        ok: false,
        exitCode: 1,
        output: "",
        error: `Could not fetch the font '${family}' (HTTP ${res.status}).`,
      };
    }
    css = await res.text();
  } catch (err: any) {
    return {
      ok: false,
      exitCode: 1,
      output: "",
      error: `Could not fetch the font '${family}': ${err?.message || String(err)}`,
    };
  }

  const realFamily = parseFontFamily(css) || (known ? known.family : family);
  const faces = parseFontFaceUrls(css);
  const face = faces.find((f) => f.style === "normal" && f.weight === String(weight)) ?? faces[0];
  if (!face) {
    return {
      ok: false,
      exitCode: 1,
      output: "",
      error: `The font '${family}' was found, but it has no downloadable file.`,
    };
  }

  let bytes: Uint8Array;
  try {
    const res = await doFetch(face.url, { headers: { "User-Agent": "Mozilla/5.0" } });
    if (!res.ok) {
      return {
        ok: false,
        exitCode: 1,
        output: "",
        error: `Could not download the font file (HTTP ${res.status}).`,
      };
    }
    bytes = new Uint8Array(await res.arrayBuffer());
  } catch (err: any) {
    return {
      ok: false,
      exitCode: 1,
      output: "",
      error: `Could not download the font file: ${err?.message || String(err)}`,
    };
  }
  if (bytes.byteLength === 0) {
    return { ok: false, exitCode: 1, output: "", error: "The downloaded font file was empty." };
  }

  // The font is self-hosted: the file lives in the project's assets.
  const assetsDir = path.join(cwd, "assets", "fonts");
  fs.mkdirSync(assetsDir, { recursive: true });
  const fileName = `${fontSlug(realFamily)}-${weight}.woff2`;
  const absPath = path.join(assetsDir, fileName);
  fs.writeFileSync(absPath, bytes);
  const relative = `assets/fonts/${fileName}`;

  // The manifest points at it.
  manifest.settings = manifest.settings || {};
  const fonts = Array.isArray(manifest.settings.fonts) ? manifest.settings.fonts : [];
  const existing = fonts.findIndex((font: any) => String(font?.family) === realFamily);
  const entry = {
    family: realFamily,
    source: relative,
    weights: [weight],
    style: "normal",
    display: "swap",
  };
  if (existing >= 0) fonts[existing] = { ...fonts[existing], ...entry };
  else fonts.push(entry);
  manifest.settings.fonts = fonts;
  fs.writeFileSync(path.join(cwd, MANIFEST), JSON.stringify(manifest, null, 2) + "\n", "utf-8");

  const output = options.json
    ? JSON.stringify({ success: true, family: realFamily, source: relative, bytes: bytes.byteLength }, null, 2)
    : `Added ${realFamily} (${weight}) as ${relative} (${Math.round(bytes.byteLength / 1024)} kB).\nIt is self-hosted: the page never calls out to a font CDN.`;
  return { ok: true, exitCode: 0, output };
}
