import * as fs from "node:fs";
import * as path from "node:path";
import {
  novaFontCatalog,
  findNovaFontFamily,
  downloadFontFile,
  addFontToManifest,
  fontSlug,
} from "@nova/web-engine";

export { fontSlug };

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

  const downloaded = await downloadFontFile({
    family,
    weight: options.weight,
    projectDir: cwd,
    fetchImpl: options.fetchImpl,
  });
  if (!downloaded.ok) {
    return { ok: false, exitCode: 1, output: "", error: downloaded.error || "Could not add the font." };
  }
  const added = addFontToManifest(cwd, downloaded.family, downloaded.source, [options.weight ?? 400]);
  if (!added.ok) {
    return { ok: false, exitCode: 1, output: "", error: added.error || "Could not update the manifest." };
  }

  const output = options.json
    ? JSON.stringify(
        { success: true, family: downloaded.family, source: downloaded.source, bytes: downloaded.bytes },
        null,
        2
      )
    : `Added ${downloaded.family} (${weight}) as ${downloaded.source} (${Math.round(downloaded.bytes / 1024)} kB).\nIt is self-hosted: the page never calls out to a font CDN.`;
  return { ok: true, exitCode: 0, output };
}
