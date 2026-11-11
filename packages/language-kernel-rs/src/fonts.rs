//! The font catalog (the F-40 `packages/web-engine/font-catalog.ts` port for
//! the `GET /__nova_api/fonts` surface, generated table-first from the TS
//! source). Nova never bundles font files; the catalog lists the real family
//! names the design panel offers and the `installed` flag comes from the
//! manifest `settings.fonts` list.

use serde_json::{json, Map, Value};

/// A catalog family as the wire shape of the TS `NovaFontFamily`.
pub struct Family {
    pub family: &'static str,
    pub category: &'static str,
    pub weights: &'static [u32],
    pub styles: &'static [&'static str],
}

const SANS: &str = "sans-serif";
const SERIF: &str = "serif";
const DISPLAY: &str = "display";
const HAND: &str = "handwriting";
const MONO: &str = "monospace";

/// The raw catalogue in the TS order (duplicates included;
/// `nova_font_catalog` dedupes by first occurrence and sorts by family).
pub const CATALOG: &[Family] = &[
    Family { family: "Inter", category: SANS, weights: &[100, 200, 300, 400, 500, 600, 700, 800, 900], styles: &["normal"] },
    Family { family: "Roboto", category: SANS, weights: &[100, 300, 400, 500, 700, 900], styles: &["normal"] },
    Family { family: "Open Sans", category: SANS, weights: &[300, 400, 500, 600, 700, 800], styles: &["normal"] },
    Family { family: "Montserrat", category: SANS, weights: &[100, 200, 300, 400, 500, 600, 700, 800, 900], styles: &["normal"] },
    Family { family: "Poppins", category: SANS, weights: &[100, 200, 300, 400, 500, 600, 700, 800, 900], styles: &["normal"] },
    Family { family: "Lato", category: SANS, weights: &[100, 300, 400, 700, 900], styles: &["normal"] },
    Family { family: "Raleway", category: SANS, weights: &[100, 200, 300, 400, 500, 600, 700, 800, 900], styles: &["normal"] },
    Family { family: "Nunito", category: SANS, weights: &[200, 300, 400, 600, 700, 800, 900], styles: &["normal"] },
    Family { family: "Nunito Sans", category: SANS, weights: &[200, 300, 400, 600, 700, 800, 900], styles: &["normal"] },
    Family { family: "Work Sans", category: SANS, weights: &[100, 200, 300, 400, 500, 600, 700, 800, 900], styles: &["normal"] },
    Family { family: "Rubik", category: SANS, weights: &[300, 400, 500, 600, 700, 800, 900], styles: &["normal"] },
    Family { family: "Karla", category: SANS, weights: &[200, 300, 400, 500, 600, 700, 800], styles: &["normal"] },
    Family { family: "Mulish", category: SANS, weights: &[200, 300, 400, 500, 600, 700, 800, 900], styles: &["normal"] },
    Family { family: "Manrope", category: SANS, weights: &[200, 300, 400, 500, 600, 700, 800], styles: &["normal"] },
    Family { family: "DM Sans", category: SANS, weights: &[100, 200, 300, 400, 500, 600, 700, 800, 900], styles: &["normal"] },
    Family { family: "DM Serif Display", category: SANS, weights: &[400], styles: &["normal"] },
    Family { family: "Outfit", category: SANS, weights: &[100, 200, 300, 400, 500, 600, 700, 800, 900], styles: &["normal"] },
    Family { family: "Sora", category: SANS, weights: &[100, 200, 300, 400, 500, 600, 700, 800], styles: &["normal"] },
    Family { family: "Space Grotesk", category: SANS, weights: &[300, 400, 500, 600, 700], styles: &["normal"] },
    Family { family: "Manrope", category: SANS, weights: &[200, 300, 400, 500, 600, 700, 800], styles: &["normal"] },
    Family { family: "Plus Jakarta Sans", category: SANS, weights: &[200, 300, 400, 500, 600, 700, 800], styles: &["normal"] },
    Family { family: "Figtree", category: SANS, weights: &[300, 400, 500, 600, 700, 800, 900], styles: &["normal"] },
    Family { family: "Urbanist", category: SANS, weights: &[100, 200, 300, 400, 500, 600, 700, 800, 900], styles: &["normal"] },
    Family { family: "Onest", category: SANS, weights: &[100, 200, 300, 400, 500, 600, 700, 800, 900], styles: &["normal"] },
    Family { family: "Geist", category: SANS, weights: &[100, 200, 300, 400, 500, 600, 700, 800, 900], styles: &["normal"] },
    Family { family: "Hanken Grotesk", category: SANS, weights: &[100, 200, 300, 400, 500, 600, 700, 800, 900], styles: &["normal"] },
    Family { family: "Be Vietnam Pro", category: SANS, weights: &[100, 200, 300, 400, 500, 600, 700, 800, 900], styles: &["normal"] },
    Family { family: "Public Sans", category: SANS, weights: &[100, 200, 300, 400, 500, 600, 700, 800, 900], styles: &["normal"] },
    Family { family: "Source Sans 3", category: SANS, weights: &[200, 300, 400, 500, 600, 700, 800, 900], styles: &["normal"] },
    Family { family: "IBM Plex Sans", category: SANS, weights: &[100, 200, 300, 400, 500, 600, 700], styles: &["normal"] },
    Family { family: "Archivo", category: SANS, weights: &[100, 200, 300, 400, 500, 600, 700, 800, 900], styles: &["normal"] },
    Family { family: "Barlow", category: SANS, weights: &[100, 200, 300, 400, 500, 600, 700, 800, 900], styles: &["normal"] },
    Family { family: "Oswald", category: SANS, weights: &[200, 300, 400, 500, 600, 700], styles: &["normal"] },
    Family { family: "Anton", category: SANS, weights: &[400], styles: &["normal"] },
    Family { family: "Bebas Neue", category: SANS, weights: &[400], styles: &["normal"] },
    Family { family: "Righteous", category: SANS, weights: &[400], styles: &["normal"] },
    Family { family: "Raleway Dots", category: SANS, weights: &[400], styles: &["normal"] },
    Family { family: "Jost", category: SANS, weights: &[100, 200, 300, 400, 500, 600, 700, 800, 900], styles: &["normal"] },
    Family { family: "Quicksand", category: SANS, weights: &[300, 400, 500, 600, 700], styles: &["normal"] },
    Family { family: "Comfortaa", category: SANS, weights: &[300, 400, 500, 600, 700], styles: &["normal"] },
    Family { family: "Fredoka", category: SANS, weights: &[300, 400, 500, 600, 700], styles: &["normal"] },
    Family { family: "Sora Variable", category: SANS, weights: &[100, 200, 300, 400, 500, 600, 700, 800], styles: &["normal"] },
    Family { family: "Lexend", category: SANS, weights: &[100, 200, 300, 400, 500, 600, 700], styles: &["normal"] },
    Family { family: "Assistant", category: SANS, weights: &[200, 300, 400, 500, 600, 700, 800], styles: &["normal"] },
    Family { family: "Overpass", category: SANS, weights: &[100, 200, 300, 400, 500, 600, 700, 800, 900], styles: &["normal"] },
    Family { family: "Red Hat Display", category: SANS, weights: &[300, 400, 500, 600, 700, 900], styles: &["normal"] },
    Family { family: "Epilogue", category: SANS, weights: &[100, 200, 300, 400, 500, 600, 700, 800, 900], styles: &["normal"] },
    Family { family: "Albert Sans", category: SANS, weights: &[100, 200, 300, 400, 500, 600, 700, 800, 900], styles: &["normal"] },
    Family { family: "Schibsted Grotesk", category: SANS, weights: &[400, 500, 600, 700, 800, 900], styles: &["normal"] },
    Family { family: "Instrument Sans", category: SANS, weights: &[400, 500, 600, 700], styles: &["normal"] },
    Family { family: "Wix Madefor Display", category: SANS, weights: &[400, 500, 600, 700, 800], styles: &["normal"] },
    Family { family: "Host Grotesk", category: SANS, weights: &[300, 400, 500, 600, 700], styles: &["normal"] },
    Family { family: "Bricolage Grotesque", category: SANS, weights: &[200, 300, 400, 500, 600, 700, 800], styles: &["normal"] },
    Family { family: "Anybody", category: SANS, weights: &[100, 200, 300, 400, 500, 600, 700, 800, 900], styles: &["normal"] },
    Family { family: "Darker Grotesque", category: SANS, weights: &[100, 200, 300, 400, 500, 600, 700, 800, 900], styles: &["normal"] },
    Family { family: "Archivo Black", category: SANS, weights: &[400], styles: &["normal"] },
    Family { family: "Passion One", category: SANS, weights: &[400, 700, 900], styles: &["normal"] },
    Family { family: "Titan One", category: SANS, weights: &[400], styles: &["normal"] },
    Family { family: "Staatliches", category: SANS, weights: &[400], styles: &["normal"] },
    Family { family: "Unbounded", category: SANS, weights: &[200, 300, 400, 500, 600, 700, 800, 900], styles: &["normal"] },
    Family { family: "Chakra Petch", category: SANS, weights: &[300, 400, 500, 600, 700], styles: &["normal"] },
    Family { family: "Orbitron", category: SANS, weights: &[400, 500, 600, 700, 800, 900], styles: &["normal"] },
    Family { family: "Michroma", category: SANS, weights: &[400], styles: &["normal"] },
    Family { family: "Rajdhani", category: SANS, weights: &[300, 400, 500, 600, 700], styles: &["normal"] },
    Family { family: "Syne", category: SANS, weights: &[400, 500, 600, 700, 800], styles: &["normal"] },
    Family { family: "Syne Mono", category: SANS, weights: &[400, 700], styles: &["normal"] },
    Family { family: "Martian Mono", category: SANS, weights: &[100, 200, 300, 400, 500, 600, 700, 800], styles: &["normal"] },
    Family { family: "Azeret Mono", category: SANS, weights: &[100, 200, 300, 400, 500, 600, 700, 800, 900], styles: &["normal"] },
    Family { family: "Playfair Display", category: SERIF, weights: &[400, 500, 600, 700, 800, 900], styles: &["normal", "italic"] },
    Family { family: "Merriweather", category: SERIF, weights: &[300, 400, 700, 900], styles: &["normal", "italic"] },
    Family { family: "Lora", category: SERIF, weights: &[400, 500, 600, 700], styles: &["normal", "italic"] },
    Family { family: "Cormorant Garamond", category: SERIF, weights: &[300, 400, 500, 600, 700], styles: &["normal", "italic"] },
    Family { family: "EB Garamond", category: SERIF, weights: &[400, 500, 600, 700, 800], styles: &["normal", "italic"] },
    Family { family: "Libre Baskerville", category: SERIF, weights: &[400, 700], styles: &["normal", "italic"] },
    Family { family: "Baskervville", category: SERIF, weights: &[400, 500, 600, 700, 800, 900], styles: &["normal", "italic"] },
    Family { family: "Crimson Pro", category: SERIF, weights: &[200, 300, 400, 500, 600, 700], styles: &["normal", "italic"] },
    Family { family: "Crimson Text", category: SERIF, weights: &[400], styles: &["normal", "italic"] },
    Family { family: "Spectral", category: SERIF, weights: &[200, 300, 400, 500, 600, 700, 800], styles: &["normal", "italic"] },
    Family { family: "Source Serif 4", category: SERIF, weights: &[200, 300, 400, 500, 600, 700, 800, 900], styles: &["normal", "italic"] },
    Family { family: "IBM Plex Serif", category: SERIF, weights: &[100, 200, 300, 400, 500, 600, 700], styles: &["normal", "italic"] },
    Family { family: "Noto Serif", category: SERIF, weights: &[400, 500, 600, 700], styles: &["normal", "italic"] },
    Family { family: "Noto Serif Display", category: SERIF, weights: &[400, 500, 600, 700, 800, 900], styles: &["normal", "italic"] },
    Family { family: "DM Serif Text", category: SERIF, weights: &[400], styles: &["normal", "italic"] },
    Family { family: "Fraunces", category: SERIF, weights: &[100, 200, 300, 400, 500, 600, 700, 800, 900], styles: &["normal", "italic"] },
    Family { family: "Newsreader", category: SERIF, weights: &[200, 300, 400, 500, 600, 700], styles: &["normal", "italic"] },
    Family { family: "Instrument Serif", category: SERIF, weights: &[400], styles: &["normal", "italic"] },
    Family { family: "Bodoni Moda", category: SERIF, weights: &[400, 500, 600, 700, 800, 900], styles: &["normal", "italic"] },
    Family { family: "Prata", category: SERIF, weights: &[400], styles: &["normal", "italic"] },
    Family { family: "Abril Fatface", category: SERIF, weights: &[400], styles: &["normal", "italic"] },
    Family { family: "Young Serif", category: SERIF, weights: &[400], styles: &["normal", "italic"] },
    Family { family: "Libre Caslon Display", category: SERIF, weights: &[400], styles: &["normal", "italic"] },
    Family { family: "Cardo", category: SERIF, weights: &[400, 700], styles: &["normal", "italic"] },
    Family { family: "Gelasio", category: SERIF, weights: &[400, 500, 600, 700], styles: &["normal", "italic"] },
    Family { family: "Vollkorn", category: SERIF, weights: &[400, 500, 600, 700, 800, 900], styles: &["normal", "italic"] },
    Family { family: "Zilla Slab", category: SERIF, weights: &[300, 400, 500, 600, 700], styles: &["normal", "italic"] },
    Family { family: "Bungee", category: DISPLAY, weights: &[400], styles: &["normal"] },
    Family { family: "Bungee Shade", category: DISPLAY, weights: &[400], styles: &["normal"] },
    Family { family: "Monoton", category: DISPLAY, weights: &[400], styles: &["normal"] },
    Family { family: "Silkscreen", category: DISPLAY, weights: &[400, 700], styles: &["normal"] },
    Family { family: "Press Start 2P", category: DISPLAY, weights: &[400], styles: &["normal"] },
    Family { family: "Pixelify Sans", category: DISPLAY, weights: &[400, 500, 600, 700], styles: &["normal"] },
    Family { family: "Rubik Mono One", category: DISPLAY, weights: &[400], styles: &["normal"] },
    Family { family: "Rubik Wet & Messy", category: DISPLAY, weights: &[400], styles: &["normal"] },
    Family { family: "Shrikhand", category: DISPLAY, weights: &[400], styles: &["normal"] },
    Family { family: "Cinzel", category: DISPLAY, weights: &[400, 500, 600, 700, 800, 900], styles: &["normal"] },
    Family { family: "Cinzel Decorative", category: DISPLAY, weights: &[400, 700, 900], styles: &["normal"] },
    Family { family: "Marcellus", category: DISPLAY, weights: &[400], styles: &["normal"] },
    Family { family: "Forum", category: DISPLAY, weights: &[400], styles: &["normal"] },
    Family { family: "Gilda Display", category: DISPLAY, weights: &[400], styles: &["normal"] },
    Family { family: "Yeseva One", category: DISPLAY, weights: &[400], styles: &["normal"] },
    Family { family: "Alfa Slab One", category: DISPLAY, weights: &[400], styles: &["normal"] },
    Family { family: "Bevan", category: DISPLAY, weights: &[400], styles: &["normal"] },
    Family { family: "Ultra", category: DISPLAY, weights: &[400], styles: &["normal"] },
    Family { family: "Bungee Inline", category: DISPLAY, weights: &[400], styles: &["normal"] },
    Family { family: "Diplomata SC", category: DISPLAY, weights: &[400], styles: &["normal"] },
    Family { family: "MedievalSharp", category: DISPLAY, weights: &[400], styles: &["normal"] },
    Family { family: "Kirang Haerang", category: DISPLAY, weights: &[400], styles: &["normal"] },
    Family { family: "Big Shoulders Display", category: DISPLAY, weights: &[100, 200, 300, 400, 500, 600, 700, 800, 900], styles: &["normal"] },
    Family { family: "Big Shoulders Stencil Display", category: DISPLAY, weights: &[100, 200, 300, 400, 500, 600, 700, 800, 900], styles: &["normal"] },
    Family { family: "Dela Gothic One", category: DISPLAY, weights: &[400], styles: &["normal"] },
    Family { family: "Zen Antique", category: DISPLAY, weights: &[400], styles: &["normal"] },
    Family { family: "Train One", category: DISPLAY, weights: &[400], styles: &["normal"] },
    Family { family: "Rubik Bubbles", category: DISPLAY, weights: &[400, 500, 600, 700, 800, 900], styles: &["normal"] },
    Family { family: "Jacques Francois Shadow", category: DISPLAY, weights: &[400], styles: &["normal"] },
    Family { family: "Rye", category: DISPLAY, weights: &[400], styles: &["normal"] },
    Family { family: "Emilys Candy", category: DISPLAY, weights: &[400], styles: &["normal"] },
    Family { family: "Cute Flower", category: DISPLAY, weights: &[400], styles: &["normal"] },
    Family { family: "Iceberg", category: DISPLAY, weights: &[400], styles: &["normal"] },
    Family { family: "New Rocker", category: DISPLAY, weights: &[400, 700, 800, 900], styles: &["normal"] },
    Family { family: "Righteous Display", category: DISPLAY, weights: &[400], styles: &["normal"] },
    Family { family: "Redacted Script", category: DISPLAY, weights: &[400], styles: &["normal"] },
    Family { family: "Dancing Script", category: HAND, weights: &[400, 500, 600, 700], styles: &["normal"] },
    Family { family: "Pacifico", category: HAND, weights: &[400], styles: &["normal"] },
    Family { family: "Caveat", category: HAND, weights: &[400, 500, 600, 700], styles: &["normal"] },
    Family { family: "Caveat Brush", category: HAND, weights: &[400], styles: &["normal"] },
    Family { family: "Satisfy", category: HAND, weights: &[400], styles: &["normal"] },
    Family { family: "Great Vibes", category: HAND, weights: &[400], styles: &["normal"] },
    Family { family: "Parisienne", category: HAND, weights: &[400], styles: &["normal"] },
    Family { family: "Kaushan Script", category: HAND, weights: &[400], styles: &["normal"] },
    Family { family: "Sacramento", category: HAND, weights: &[400], styles: &["normal"] },
    Family { family: "Shadows Into Light", category: HAND, weights: &[400], styles: &["normal"] },
    Family { family: "Indie Flower", category: HAND, weights: &[400], styles: &["normal"] },
    Family { family: "Permanent Marker", category: HAND, weights: &[400], styles: &["normal"] },
    Family { family: "Architects Daughter", category: HAND, weights: &[400], styles: &["normal"] },
    Family { family: "Patrick Hand", category: HAND, weights: &[400], styles: &["normal"] },
    Family { family: "Gloria Hallelujah", category: HAND, weights: &[400], styles: &["normal"] },
    Family { family: "Lobster", category: HAND, weights: &[400], styles: &["normal"] },
    Family { family: "Lobster Two", category: HAND, weights: &[400, 700], styles: &["normal"] },
    Family { family: "Courgette", category: HAND, weights: &[400], styles: &["normal"] },
    Family { family: "Dancing Script", category: HAND, weights: &[400, 500, 600, 700], styles: &["normal"] },
    Family { family: "Yellowtail", category: HAND, weights: &[400], styles: &["normal"] },
    Family { family: "Kalam", category: HAND, weights: &[300, 400, 700], styles: &["normal"] },
    Family { family: "Nothing You Could Do", category: HAND, weights: &[400], styles: &["normal"] },
    Family { family: "Reenie Beanie", category: HAND, weights: &[400], styles: &["normal"] },
    Family { family: "Sriracha", category: HAND, weights: &[400], styles: &["normal"] },
    Family { family: "Rowdies", category: HAND, weights: &[400], styles: &["normal"] },
    Family { family: "Caveat Brush", category: HAND, weights: &[400], styles: &["normal"] },
    Family { family: "Moirai One", category: HAND, weights: &[400], styles: &["normal"] },
    Family { family: "Rubik Spray Paint", category: HAND, weights: &[400], styles: &["normal"] },
    Family { family: "Bungee Shade", category: HAND, weights: &[400], styles: &["normal"] },
    Family { family: "JetBrains Mono", category: MONO, weights: &[100, 200, 300, 400, 500, 600, 700, 800], styles: &["normal", "italic"] },
    Family { family: "Fira Code", category: MONO, weights: &[300, 400, 500, 600, 700], styles: &["normal", "italic"] },
    Family { family: "Fira Mono", category: MONO, weights: &[400, 500, 700], styles: &["normal", "italic"] },
    Family { family: "Source Code Pro", category: MONO, weights: &[200, 300, 400, 500, 600, 700], styles: &["normal", "italic"] },
    Family { family: "IBM Plex Mono", category: MONO, weights: &[100, 200, 300, 400, 500, 600, 700], styles: &["normal", "italic"] },
    Family { family: "Space Mono", category: MONO, weights: &[400, 700], styles: &["normal", "italic"] },
    Family { family: "Roboto Mono", category: MONO, weights: &[100, 200, 300, 400, 500, 600, 700], styles: &["normal", "italic"] },
    Family { family: "Inconsolata", category: MONO, weights: &[300, 400, 500, 600, 700], styles: &["normal", "italic"] },
    Family { family: "Ubuntu Mono", category: MONO, weights: &[400, 700], styles: &["normal", "italic"] },
    Family { family: "Cousine", category: MONO, weights: &[400, 700], styles: &["normal", "italic"] },
    Family { family: "Cutive Mono", category: MONO, weights: &[400], styles: &["normal"] },
    Family { family: "Major Mono Display", category: MONO, weights: &[400], styles: &["normal"] },
    Family { family: "VT323", category: MONO, weights: &[400], styles: &["normal"] },
    Family { family: "Share Tech Mono", category: MONO, weights: &[400], styles: &["normal"] },
    Family { family: "Azeret Mono", category: MONO, weights: &[100, 200, 300, 400, 500, 600, 700, 800, 900], styles: &["normal"] },
    Family { family: "Martian Mono", category: MONO, weights: &[100, 200, 300, 400, 500, 600, 700, 800], styles: &["normal"] },
    Family { family: "DM Mono", category: MONO, weights: &[300, 400, 500], styles: &["normal", "italic"] },
    Family { family: "Spline Sans Mono", category: MONO, weights: &[300, 400, 500, 600, 700], styles: &["normal", "italic"] },
    Family { family: "Geist Mono", category: MONO, weights: &[100, 200, 300, 400, 500, 600, 700, 800, 900], styles: &["normal"] },
];

/// TS `novaFontCatalog`: dedupe by family (first occurrence wins), sort by
/// the family name (an ASCII-equivalent locale collation: case-insensitive
/// letters first, then the byte order that the ICU default matches on these
/// all-ASCII families).
pub fn nova_font_catalog() -> Vec<&'static Family> {
    let mut seen: Vec<&'static Family> = Vec::new();
    for font in CATALOG {
        if !seen.iter().any(|f| f.family == font.family) {
            seen.push(font);
        }
    }
    seen.sort_by(|a, b| {
        let la = a.family.to_ascii_lowercase();
        let lb = b.family.to_ascii_lowercase();
        la.cmp(&lb).then_with(|| a.family.cmp(b.family))
    });
    seen
}

/// The catalog rows as the API JSON (`installed` folded from the manifest
/// font family list; `variable` never set in the TS catalog either).
pub fn font_catalog_json(installed: &[String]) -> Vec<Value> {
    nova_font_catalog()
        .iter()
        .map(|font| {
            let mut map = Map::new();
            map.insert("family".to_string(), json!(font.family));
            map.insert("category".to_string(), json!(font.category));
            map.insert(
                "weights".to_string(),
                json!(font.weights.iter().collect::<Vec<_>>()),
            );
            map.insert("styles".to_string(), json!(font.styles.iter().collect::<Vec<_>>()));
            map.insert("installed".to_string(), json!(installed.iter().any(|f| f == font.family)));
            Value::Object(map)
        })
        .collect()
}

// ---------------------------------------------------------------------------
// The font downloader (the TS `font-download.ts` port, slice 7)
// ---------------------------------------------------------------------------

/// A file-safe name for a family: "Playfair Display" -> "playfair-display".
pub fn font_slug(family: &str) -> String {
    let mut slug = String::new();
    let mut last_sep = false;
    for ch in family.trim().chars() {
        if ch.is_ascii_lowercase() || ch.is_ascii_digit() || ch.is_ascii_uppercase() {
            slug.push(ch.to_ascii_lowercase());
            last_sep = false;
        } else if !last_sep {
            slug.push('-');
            last_sep = true;
        }
    }
    while slug.starts_with('-') {
        slug.remove(0);
    }
    while slug.ends_with('-') {
        slug.pop();
    }
    slug
}

/// The catalog entry for a family name (TS `findNovaFontFamily`).
pub fn find_nova_font_family(name: &str) -> Option<&'static Family> {
    let wanted = name.trim().to_ascii_lowercase();
    nova_font_catalog()
        .into_iter()
        .find(|font| font.family.to_ascii_lowercase() == wanted)
}

/// The Google Fonts host (the `NOVA_FONT_FETCH_BASE` env only swaps it in
/// the kernel's socket suite — the TS suite injects its fetchImpl on the
/// same code path; the shipped flow always uses the real host).
const GOOGLE_FONTS_BASE: &str = "https://fonts.googleapis.com";

/// The browser UA Google Fonts keys its woff2 delivery on.
const BROWSER_UA: &str =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36";

fn fetch_url_for(url: &str) -> String {
    let Ok(base) = std::env::var("NOVA_FONT_FETCH_BASE") else {
        return url.to_string();
    };
    if base.is_empty() {
        return url.to_string();
    }
    let trimmed = base.trim_end_matches('/');
    if let Some(rest) = url.strip_prefix(GOOGLE_FONTS_BASE) {
        format!("{trimmed}{rest}")
    } else if let Some(rest_full) = url.strip_prefix("https://") {
        // The @font-face URLs come from the stylesheet byte-for-byte (the TS
        // fetchImpl follows them into the mock too); rewrite the whole host
        // onto the fetch base, not just the Google one.
        let Some(slash) = rest_full.find('/') else {
            return trimmed.to_string();
        };
        format!("{trimmed}{}", &rest_full[slash..])
    } else {
        url.to_string()
    }
}

/// The CSS request for a family (TS `googleFontsCssUrl`).
pub fn google_fonts_css_url(family: &str, weights: Option<&[u16]>, styles: &[&str]) -> String {
    let name = family.trim().replace(char::is_whitespace, "+");
    let axis = if styles.len() > 1 {
        let mut parts = Vec::new();
        for _style in styles {
            let list = weights
                .filter(|w| !w.is_empty())
                .map(|w| {
                    w.iter()
                        .map(|n| n.to_string())
                        .collect::<Vec<_>>()
                        .join(";")
                })
                .unwrap_or_default();
            parts.push(format!("ital,wght{list}"));
        }
        parts.join(",")
    } else {
        let weights_part = weights
            .filter(|w| !w.is_empty())
            .map(|w| {
                w.iter()
                    .map(|n| n.to_string())
                    .collect::<Vec<_>>()
                    .join(";")
            })
            .unwrap_or_default();
        format!("wght@{weights_part}")
    };
    format!("{GOOGLE_FONTS_BASE}/css2?family={name}:{axis}&display=swap")
}

/// The woff2 face in one `@font-face` block.
pub struct FontFace {
    pub url: String,
    pub weight: String,
    pub style: String,
}

/// The woff2 URLs in a Google Fonts stylesheet (TS `parseFontFaceUrls`).
pub fn parse_font_face_urls(css: &str) -> Vec<FontFace> {
    let mut faces = Vec::new();
    for block in css.split("@font-face").skip(1) {
        let Some(url) = find_woff2_url(block) else { continue };
        let weight = match_css_property(block, "font-weight");
        let style = match_css_property(block, "font-style");
        faces.push(FontFace {
            url,
            weight: weight.unwrap_or_else(|| "400".to_string()),
            style: style.unwrap_or_else(|| "normal".to_string()),
        });
    }
    faces
}

/// The `url(…woff2)` capture, when present (the TS
/// `/url\((https:\/\/[^)]+\.woff2)\)/` regex; `http://` is accepted too so
/// the socket suite's mock origin is followed the same way the TS fetch
/// follows it).
fn find_woff2_url(block: &str) -> Option<String> {
    let idx = block.find("url(http")?;
    let rest = &block[idx + 4..];
    let end = rest.find(')')?;
    let url = &rest[..end];
    if url.ends_with(".woff2") {
        Some(url.to_string())
    } else {
        None
    }
}

/// The `font-weight:` / `font-style:` capture of the TS regexes.
fn match_css_property(block: &str, property: &str) -> Option<String> {
    let idx = block.find(property)?;
    let after = block[idx + property.len()..].strip_prefix(':')?;
    let after = after.trim_start();
    let end = after.find([';', '}'])?;
    Some(after[..end].trim().to_string())
}

/// The family name in a Google Fonts stylesheet (TS `parseFontFamily`).
pub fn parse_font_family(css: &str) -> Option<String> {
    let idx = css.find("font-family:")?;
    let after = css[idx + "font-family:".len()..].trim_start();
    let after = after.strip_prefix('\'')?;
    let end = after.find('\'')?;
    Some(after[..end].to_string())
}

/// The exact `f.style === "normal" && f.weight === String(weight)` match.
fn face_matches(face: &FontFace, weight: u16) -> bool {
    face.style == "normal" && face.weight == weight.to_string()
}

/// `downloadFontFile`'s result record.
pub struct DownloadResult {
    pub ok: bool,
    pub family: String,
    pub source: String,
    pub bytes: u64,
    pub error: Option<String>,
}

fn download_error(family: &str, message: impl Into<String>) -> DownloadResult {
    DownloadResult {
        ok: false,
        family: family.to_string(),
        source: String::new(),
        bytes: 0,
        error: Some(message.into()),
    }
}

async fn http_get(url: &str) -> Result<(u16, Vec<u8>), String> {
    let response = reqwest::Client::new()
        .get(fetch_url_for(url))
        .header("User-Agent", BROWSER_UA)
        .send()
        .await
        .map_err(|err| err.to_string())?;
    let status = response.status().as_u16();
    let body = response.bytes().await.map_err(|err| err.to_string())?;
    Ok((status, body.to_vec()))
}

/// Download a family and store it in the project's assets — the exact TS
/// `downloadFontFile` flow: catalog match -> stylesheet -> the normal-style
/// face for the weight (else the first face) -> the woff2 file -> self-hosted
/// `<root>/assets/fonts` storage.
pub async fn download_font_file(
    project_dir: &std::path::Path,
    family: &str,
    weight: Option<u16>,
) -> DownloadResult {
    let family = family.trim();
    if family.is_empty() {
        return download_error("", "A family name is required.");
    }
    let known = find_nova_font_family(family);
    let weight = weight.filter(|w| *w > 0).unwrap_or(400);
    let styles: Vec<&str> = match known {
        Some(entry) => entry.styles.to_vec(),
        None => vec!["normal"],
    };

    let (status, css_bytes) = match http_get(&google_fonts_css_url(
        known.map(|entry| entry.family).unwrap_or(family),
        Some(&[weight]),
        &styles,
    ))
    .await
    {
        Ok(pair) => pair,
        Err(message) => {
            return download_error(family, format!("Could not fetch the font '{family}': {message}"))
        }
    };
    if !(200..300).contains(&status) {
        return download_error(family, format!("Could not fetch the font '{family}' (HTTP {status})."));
    }
    let Ok(css) = String::from_utf8(css_bytes) else {
        return download_error(
            family,
            format!("Could not fetch the font '{family}': the stylesheet is not UTF-8."),
        );
    };

    let real_family = parse_font_family(&css)
        .unwrap_or_else(|| known.map(|entry| entry.family).unwrap_or(family).to_string());
    let faces = parse_font_face_urls(&css);
    let Some(face) = faces
        .iter()
        .find(|f| face_matches(f, weight))
        .or_else(|| faces.first())
    else {
        return download_error(
            &real_family,
            format!("The font '{family}' was found, but it has no downloadable file."),
        );
    };

    let (status, woff2) = match http_get(&face.url).await {
        Ok(pair) => pair,
        Err(message) => {
            return download_error(&real_family, format!("Could not download the font file: {message}"))
        }
    };
    if !(200..300).contains(&status) {
        return download_error(&real_family, format!("Could not download the font file (HTTP {status})."));
    }
    if woff2.is_empty() {
        return download_error(&real_family, "The downloaded font file was empty.");
    }

    let assets_dir = project_dir.join("assets").join("fonts");
    let _ = std::fs::create_dir_all(&assets_dir);
    let file_name = format!("{}-{}.woff2", font_slug(&real_family), weight);
    let bytes_len = woff2.len() as u64;
    if std::fs::write(assets_dir.join(&file_name), &woff2).is_err() {
        return download_error(&real_family, "The font file could not be written.");
    }

    DownloadResult {
        ok: true,
        family: real_family,
        source: format!("assets/fonts/{file_name}"),
        bytes: bytes_len,
        error: None,
    }
}

/// Point the manifest at a self-hosted font (the TS `addFontToManifest`).
pub fn add_font_to_manifest(
    project_dir: &std::path::Path,
    family: &str,
    source: &str,
    weights: &[u16],
) -> Result<(), String> {
    let manifest_path = project_dir.join("nova.project.json");
    if !manifest_path.exists() {
        return Err("No nova.project.json found.".to_string());
    }
    let Ok(raw) = std::fs::read_to_string(&manifest_path) else {
        return Err("Could not read the manifest.".to_string());
    };
    let mut manifest: Value = match serde_json::from_str(&raw) {
        Ok(manifest) => manifest,
        Err(err) => return Err(format!("Could not read the manifest: {err}")),
    };
    let settings = manifest
        .as_object_mut()
        .expect("manifest object")
        .entry("settings")
        .or_insert_with(|| json!({}));
    let fonts = settings
        .as_object_mut()
        .expect("settings object")
        .entry("fonts")
        .or_insert_with(|| json!([]));
    if !fonts.is_array() {
        *fonts = json!([]);
    }
    let entry = json!({
        "family": family,
        "source": source,
        "weights": weights.iter().collect::<Vec<_>>(),
        "style": "normal",
        "display": "swap",
    });
    let mut list = fonts.as_array().cloned().unwrap_or_default();
    let existing = list.iter().position(|font| {
        font.get("family")
            .and_then(|f| f.as_str())
            .map(|f| f == family)
            .unwrap_or(false)
    });
    match existing {
        Some(pos) => {
            let mut update = list[pos].as_object().cloned().unwrap_or_default();
            if let Value::Object(entry_obj) = &entry {
                for (k, v) in entry_obj {
                    update.insert(k.clone(), v.clone());
                }
            }
            list[pos] = Value::Object(update);
        }
        None => list.push(entry),
    }
    *fonts = Value::Array(list);
    std::fs::write(
        &manifest_path,
        format!(
            "{}\n",
            serde_json::to_string_pretty(&manifest).ok().unwrap_or_default()
        ),
    )
    .map_err(|err| format!("Could not write the manifest: {err}"))
}
