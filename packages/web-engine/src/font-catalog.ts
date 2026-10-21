/**
 * The font catalog (F-40).
 *
 * Nova does not bundle font files - there are thousands of them and they
 * would dwarf the project. Instead the catalog knows the *real* families
 * (their actual names, as the foundry spells them), and `nova font add`
 * downloads the one you want and self-hosts it in the project's assets.
 *
 * The list below is a broad slice of the Google Fonts catalogue - the
 * families a real product reaches for. Any family can still be added even if
 * it is not listed here: the downloader asks Google Fonts for it by name.
 */

export interface NovaFontFamily {
  /** The real family name, as the foundry spells it. */
  family: string;
  /** The category the foundry files it under. */
  category: "sans-serif" | "serif" | "display" | "handwriting" | "monospace";
  /** The weights the family ships (400 = regular). */
  weights: number[];
  /** The styles the family ships. */
  styles: ("normal" | "italic")[];
  /** The variable axis, when the family is variable. */
  variable?: boolean;
}

const SANS = "sans-serif";
const SERIF = "serif";
const DISPLAY = "display";
const HAND = "handwriting";
const MONO = "monospace";

/** A helper: a sans-serif family with the default weights. */
const sans = (family: string, weights = [400, 500, 600, 700]): NovaFontFamily => ({
  family,
  category: SANS,
  weights,
  styles: ["normal"],
});

const serif = (family: string, weights = [400, 600, 700]): NovaFontFamily => ({
  family,
  category: SERIF,
  weights,
  styles: ["normal", "italic"],
});

export const NOVA_FONT_CATALOG: NovaFontFamily[] = [
  // ---- Sans-serif ----
  sans("Inter", [100, 200, 300, 400, 500, 600, 700, 800, 900]),
  sans("Roboto", [100, 300, 400, 500, 700, 900]),
  sans("Open Sans", [300, 400, 500, 600, 700, 800]),
  sans("Montserrat", [100, 200, 300, 400, 500, 600, 700, 800, 900]),
  sans("Poppins", [100, 200, 300, 400, 500, 600, 700, 800, 900]),
  sans("Lato", [100, 300, 400, 700, 900]),
  sans("Raleway", [100, 200, 300, 400, 500, 600, 700, 800, 900]),
  sans("Nunito", [200, 300, 400, 600, 700, 800, 900]),
  sans("Nunito Sans", [200, 300, 400, 600, 700, 800, 900]),
  sans("Work Sans", [100, 200, 300, 400, 500, 600, 700, 800, 900]),
  sans("Rubik", [300, 400, 500, 600, 700, 800, 900]),
  sans("Karla", [200, 300, 400, 500, 600, 700, 800]),
  sans("Mulish", [200, 300, 400, 500, 600, 700, 800, 900]),
  sans("Manrope", [200, 300, 400, 500, 600, 700, 800]),
  sans("DM Sans", [100, 200, 300, 400, 500, 600, 700, 800, 900]),
  sans("DM Serif Display", [400]),
  sans("Outfit", [100, 200, 300, 400, 500, 600, 700, 800, 900]),
  sans("Sora", [100, 200, 300, 400, 500, 600, 700, 800]),
  sans("Space Grotesk", [300, 400, 500, 600, 700]),
  sans("Manrope", [200, 300, 400, 500, 600, 700, 800]),
  sans("Plus Jakarta Sans", [200, 300, 400, 500, 600, 700, 800]),
  sans("Figtree", [300, 400, 500, 600, 700, 800, 900]),
  sans("Urbanist", [100, 200, 300, 400, 500, 600, 700, 800, 900]),
  sans("Onest", [100, 200, 300, 400, 500, 600, 700, 800, 900]),
  sans("Geist", [100, 200, 300, 400, 500, 600, 700, 800, 900]),
  sans("Hanken Grotesk", [100, 200, 300, 400, 500, 600, 700, 800, 900]),
  sans("Be Vietnam Pro", [100, 200, 300, 400, 500, 600, 700, 800, 900]),
  sans("Public Sans", [100, 200, 300, 400, 500, 600, 700, 800, 900]),
  sans("Source Sans 3", [200, 300, 400, 500, 600, 700, 800, 900]),
  sans("IBM Plex Sans", [100, 200, 300, 400, 500, 600, 700]),
  sans("Archivo", [100, 200, 300, 400, 500, 600, 700, 800, 900]),
  sans("Barlow", [100, 200, 300, 400, 500, 600, 700, 800, 900]),
  sans("Oswald", [200, 300, 400, 500, 600, 700]),
  sans("Anton", [400]),
  sans("Bebas Neue", [400]),
  sans("Righteous", [400]),
  sans("Raleway Dots", [400]),
  sans("Jost", [100, 200, 300, 400, 500, 600, 700, 800, 900]),
  sans("Quicksand", [300, 400, 500, 600, 700]),
  sans("Comfortaa", [300, 400, 500, 600, 700]),
  sans("Fredoka", [300, 400, 500, 600, 700]),
  sans("Sora Variable", [100, 200, 300, 400, 500, 600, 700, 800]),
  sans("Lexend", [100, 200, 300, 400, 500, 600, 700]),
  sans("Assistant", [200, 300, 400, 500, 600, 700, 800]),
  sans("Overpass", [100, 200, 300, 400, 500, 600, 700, 800, 900]),
  sans("Red Hat Display", [300, 400, 500, 600, 700, 900]),
  sans("Epilogue", [100, 200, 300, 400, 500, 600, 700, 800, 900]),
  sans("Albert Sans", [100, 200, 300, 400, 500, 600, 700, 800, 900]),
  sans("Schibsted Grotesk", [400, 500, 600, 700, 800, 900]),
  sans("Instrument Sans", [400, 500, 600, 700]),
  sans("Wix Madefor Display", [400, 500, 600, 700, 800]),
  sans("Host Grotesk", [300, 400, 500, 600, 700]),
  sans("Bricolage Grotesque", [200, 300, 400, 500, 600, 700, 800]),
  sans("Anybody", [100, 200, 300, 400, 500, 600, 700, 800, 900]),
  sans("Darker Grotesque", [100, 200, 300, 400, 500, 600, 700, 800, 900]),
  sans("Archivo Black", [400]),
  sans("Passion One", [400, 700, 900]),
  sans("Titan One", [400]),
  sans("Staatliches", [400]),
  sans("Unbounded", [200, 300, 400, 500, 600, 700, 800, 900]),
  sans("Chakra Petch", [300, 400, 500, 600, 700]),
  sans("Orbitron", [400, 500, 600, 700, 800, 900]),
  sans("Michroma", [400]),
  sans("Rajdhani", [300, 400, 500, 600, 700]),
  sans("Syne", [400, 500, 600, 700, 800]),
  sans("Syne Mono", [400, 700]),
  sans("Martian Mono", [100, 200, 300, 400, 500, 600, 700, 800]),
  sans("Azeret Mono", [100, 200, 300, 400, 500, 600, 700, 800, 900]),

  // ---- Serif ----
  serif("Playfair Display", [400, 500, 600, 700, 800, 900]),
  serif("Merriweather", [300, 400, 700, 900]),
  serif("Lora", [400, 500, 600, 700]),
  serif("Cormorant Garamond", [300, 400, 500, 600, 700]),
  serif("EB Garamond", [400, 500, 600, 700, 800]),
  serif("Libre Baskerville", [400, 700]),
  serif("Baskervville", [400, 500, 600, 700, 800, 900]),
  serif("Crimson Pro", [200, 300, 400, 500, 600, 700]),
  serif("Crimson Text", [400]),
  serif("Spectral", [200, 300, 400, 500, 600, 700, 800]),
  serif("Source Serif 4", [200, 300, 400, 500, 600, 700, 800, 900]),
  serif("IBM Plex Serif", [100, 200, 300, 400, 500, 600, 700]),
  serif("Noto Serif", [400, 500, 600, 700]),
  serif("Noto Serif Display", [400, 500, 600, 700, 800, 900]),
  serif("DM Serif Text", [400]),
  serif("Fraunces", [100, 200, 300, 400, 500, 600, 700, 800, 900]),
  serif("Newsreader", [200, 300, 400, 500, 600, 700]),
  serif("Instrument Serif", [400]),
  serif("Bodoni Moda", [400, 500, 600, 700, 800, 900]),
  serif("Prata", [400]),
  serif("Abril Fatface", [400]),
  serif("Young Serif", [400]),
  serif("Libre Caslon Display", [400]),
  serif("Cardo", [400, 700]),
  serif("Gelasio", [400, 500, 600, 700]),
  serif("Vollkorn", [400, 500, 600, 700, 800, 900]),
  serif("Zilla Slab", [300, 400, 500, 600, 700]),

  // ---- Display ----
  { family: "Bungee", category: DISPLAY, weights: [400], styles: ["normal"] },
  { family: "Bungee Shade", category: DISPLAY, weights: [400], styles: ["normal"] },
  { family: "Monoton", category: DISPLAY, weights: [400], styles: ["normal"] },
  { family: "Silkscreen", category: DISPLAY, weights: [400, 700], styles: ["normal"] },
  { family: "Press Start 2P", category: DISPLAY, weights: [400], styles: ["normal"] },
  { family: "Pixelify Sans", category: DISPLAY, weights: [400, 500, 600, 700], styles: ["normal"] },
  { family: "Rubik Mono One", category: DISPLAY, weights: [400], styles: ["normal"] },
  { family: "Rubik Wet & Messy", category: DISPLAY, weights: [400], styles: ["normal"] },
  { family: "Shrikhand", category: DISPLAY, weights: [400], styles: ["normal"] },
  { family: "Cinzel", category: DISPLAY, weights: [400, 500, 600, 700, 800, 900], styles: ["normal"] },
  { family: "Cinzel Decorative", category: DISPLAY, weights: [400, 700, 900], styles: ["normal"] },
  { family: "Marcellus", category: DISPLAY, weights: [400], styles: ["normal"] },
  { family: "Forum", category: DISPLAY, weights: [400], styles: ["normal"] },
  { family: "Gilda Display", category: DISPLAY, weights: [400], styles: ["normal"] },
  { family: "Yeseva One", category: DISPLAY, weights: [400], styles: ["normal"] },
  { family: "Alfa Slab One", category: DISPLAY, weights: [400], styles: ["normal"] },
  { family: "Bevan", category: DISPLAY, weights: [400], styles: ["normal"] },
  { family: "Ultra", category: DISPLAY, weights: [400], styles: ["normal"] },
  { family: "Bungee Inline", category: DISPLAY, weights: [400], styles: ["normal"] },
  { family: "Diplomata SC", category: DISPLAY, weights: [400], styles: ["normal"] },
  { family: "MedievalSharp", category: DISPLAY, weights: [400], styles: ["normal"] },
  { family: "Kirang Haerang", category: DISPLAY, weights: [400], styles: ["normal"] },
  { family: "Big Shoulders Display", category: DISPLAY, weights: [100, 200, 300, 400, 500, 600, 700, 800, 900], styles: ["normal"] },
  { family: "Big Shoulders Stencil Display", category: DISPLAY, weights: [100, 200, 300, 400, 500, 600, 700, 800, 900], styles: ["normal"] },
  { family: "Dela Gothic One", category: DISPLAY, weights: [400], styles: ["normal"] },
  { family: "Zen Antique", category: DISPLAY, weights: [400], styles: ["normal"] },
  { family: "Train One", category: DISPLAY, weights: [400], styles: ["normal"] },
  { family: "Rubik Bubbles", category: DISPLAY, weights: [400, 500, 600, 700, 800, 900], styles: ["normal"] },
  { family: "Jacques Francois Shadow", category: DISPLAY, weights: [400], styles: ["normal"] },
  { family: "Rye", category: DISPLAY, weights: [400], styles: ["normal"] },
  { family: "Emilys Candy", category: DISPLAY, weights: [400], styles: ["normal"] },
  { family: "Cute Flower", category: DISPLAY, weights: [400], styles: ["normal"] },
  { family: "Iceberg", category: DISPLAY, weights: [400], styles: ["normal"] },
  { family: "New Rocker", category: DISPLAY, weights: [400, 700, 800, 900], styles: ["normal"] },
  { family: "Righteous Display", category: DISPLAY, weights: [400], styles: ["normal"] },
  { family: "Redacted Script", category: DISPLAY, weights: [400], styles: ["normal"] },

  // ---- Handwriting ----
  { family: "Dancing Script", category: HAND, weights: [400, 500, 600, 700], styles: ["normal"] },
  { family: "Pacifico", category: HAND, weights: [400], styles: ["normal"] },
  { family: "Caveat", category: HAND, weights: [400, 500, 600, 700], styles: ["normal"] },
  { family: "Caveat Brush", category: HAND, weights: [400], styles: ["normal"] },
  { family: "Satisfy", category: HAND, weights: [400], styles: ["normal"] },
  { family: "Great Vibes", category: HAND, weights: [400], styles: ["normal"] },
  { family: "Parisienne", category: HAND, weights: [400], styles: ["normal"] },
  { family: "Kaushan Script", category: HAND, weights: [400], styles: ["normal"] },
  { family: "Sacramento", category: HAND, weights: [400], styles: ["normal"] },
  { family: "Shadows Into Light", category: HAND, weights: [400], styles: ["normal"] },
  { family: "Indie Flower", category: HAND, weights: [400], styles: ["normal"] },
  { family: "Permanent Marker", category: HAND, weights: [400], styles: ["normal"] },
  { family: "Architects Daughter", category: HAND, weights: [400], styles: ["normal"] },
  { family: "Patrick Hand", category: HAND, weights: [400], styles: ["normal"] },
  { family: "Gloria Hallelujah", category: HAND, weights: [400], styles: ["normal"] },
  { family: "Lobster", category: HAND, weights: [400], styles: ["normal"] },
  { family: "Lobster Two", category: HAND, weights: [400, 700], styles: ["normal"] },
  { family: "Courgette", category: HAND, weights: [400], styles: ["normal"] },
  { family: "Dancing Script", category: HAND, weights: [400, 500, 600, 700], styles: ["normal"] },
  { family: "Yellowtail", category: HAND, weights: [400], styles: ["normal"] },
  { family: "Kalam", category: HAND, weights: [300, 400, 700], styles: ["normal"] },
  { family: "Nothing You Could Do", category: HAND, weights: [400], styles: ["normal"] },
  { family: "Reenie Beanie", category: HAND, weights: [400], styles: ["normal"] },
  { family: "Sriracha", category: HAND, weights: [400], styles: ["normal"] },
  { family: "Rowdies", category: HAND, weights: [400], styles: ["normal"] },
  { family: "Caveat Brush", category: HAND, weights: [400], styles: ["normal"] },
  { family: "Moirai One", category: HAND, weights: [400], styles: ["normal"] },
  { family: "Rubik Spray Paint", category: HAND, weights: [400], styles: ["normal"] },
  { family: "Bungee Shade", category: HAND, weights: [400], styles: ["normal"] },

  // ---- Monospace ----
  { family: "JetBrains Mono", category: MONO, weights: [100, 200, 300, 400, 500, 600, 700, 800], styles: ["normal", "italic"] },
  { family: "Fira Code", category: MONO, weights: [300, 400, 500, 600, 700], styles: ["normal", "italic"] },
  { family: "Fira Mono", category: MONO, weights: [400, 500, 700], styles: ["normal", "italic"] },
  { family: "Source Code Pro", category: MONO, weights: [200, 300, 400, 500, 600, 700], styles: ["normal", "italic"] },
  { family: "IBM Plex Mono", category: MONO, weights: [100, 200, 300, 400, 500, 600, 700], styles: ["normal", "italic"] },
  { family: "Space Mono", category: MONO, weights: [400, 700], styles: ["normal", "italic"] },
  { family: "Roboto Mono", category: MONO, weights: [100, 200, 300, 400, 500, 600, 700], styles: ["normal", "italic"] },
  { family: "Inconsolata", category: MONO, weights: [300, 400, 500, 600, 700], styles: ["normal", "italic"] },
  { family: "Ubuntu Mono", category: MONO, weights: [400, 700], styles: ["normal", "italic"] },
  { family: "Cousine", category: MONO, weights: [400, 700], styles: ["normal", "italic"] },
  { family: "Cutive Mono", category: MONO, weights: [400], styles: ["normal"] },
  { family: "Major Mono Display", category: MONO, weights: [400], styles: ["normal"] },
  { family: "VT323", category: MONO, weights: [400], styles: ["normal"] },
  { family: "Share Tech Mono", category: MONO, weights: [400], styles: ["normal"] },
  { family: "Azeret Mono", category: MONO, weights: [100, 200, 300, 400, 500, 600, 700, 800, 900], styles: ["normal"] },
  { family: "Martian Mono", category: MONO, weights: [100, 200, 300, 400, 500, 600, 700, 800], styles: ["normal"] },
  { family: "DM Mono", category: MONO, weights: [300, 400, 500], styles: ["normal", "italic"] },
  { family: "Spline Sans Mono", category: MONO, weights: [300, 400, 500, 600, 700], styles: ["normal", "italic"] },
  { family: "Geist Mono", category: MONO, weights: [100, 200, 300, 400, 500, 600, 700, 800, 900], styles: ["normal"] },
];

/** The catalog, deduplicated by family name and sorted by name. */
export function novaFontCatalog(): NovaFontFamily[] {
  const seen = new Map<string, NovaFontFamily>();
  for (const font of NOVA_FONT_CATALOG) {
    if (!seen.has(font.family)) seen.set(font.family, font);
  }
  return Array.from(seen.values()).sort((a, b) => a.family.localeCompare(b.family));
}

/** The catalog entry for a family name, or undefined. */
export function findNovaFontFamily(name: string): NovaFontFamily | undefined {
  const wanted = String(name || "").trim().toLowerCase();
  return novaFontCatalog().find((font) => font.family.toLowerCase() === wanted);
}

/**
 * The CSS request for a family, with the weights and the styles. Google
 * Fonts serves the real files; Nova downloads them and self-hosts them, so
 * the project never calls out at runtime.
 */
export function googleFontsCssUrl(family: string, weights?: number[], styles: ("normal" | "italic")[] = ["normal"]): string {
  const parts: string[] = [];
  const name = family.trim().replace(/\s+/g, "+");
  if (styles.length > 1) {
    for (const style of styles) {
      const list = weights && weights.length > 0 ? `:wght@${weights.join(";")}` : "";
      parts.push(`ital,wght${list}`);
    }
  } else {
    parts.push(`wght${weights && weights.length > 0 ? `@${weights.join(";")}` : ""}`);
  }
  const axis = parts.join(",");
  const display = "swap";
  return `https://fonts.googleapis.com/css2?family=${name}:${axis}&display=${display}`;
}
