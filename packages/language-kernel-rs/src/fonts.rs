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
