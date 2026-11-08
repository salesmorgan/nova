//! The Studio component library: the eight draggable page sections behind
//! `GET/POST /__nova_api/snippets`. The TS `STUDIO_COMPONENT_LIBRARY` sources
//! are byte-copied here (the POST parses the same source, so the ids must live
//! under the same grammar); `library_category_of` is the TS bucket regex.

/// One library entry: the display name and the `.nv` source snippet.
pub struct Snippet {
    pub name: &'static str,
    pub source: &'static str,
}

/// The TS `STUDIO_COMPONENT_LIBRARY` (insertion order preserved by the array
/// scan; `serde_json::preserve_order` keeps the wire order stable too).
pub const LIBRARY: &[Snippet] = &[
    Snippet {
        name: "Hero section",
        source: "view(class: \"hero\", style_padding: \"4rem 2rem\", style_text_align: \"center\", style_background: \"linear-gradient(160deg, #0f172a, #1e293b)\", style_color: \"#f8fafc\") {\n  h1 \"Your headline here\"\n  text \"A short supporting sentence that sells the idea.\"\n  btn(class: \"btn-primary\", style_padding: \"0.75rem 1.5rem\", style_border_radius: \"8px\", style_background: \"#3b82f6\", style_color: \"#fff\", style_border: \"none\") \"Get started\"\n}",
    },
    Snippet {
        name: "Feature grid",
        source: "view(class: \"features\", style_display: \"grid\", style_grid_template_columns: \"repeat(3, 1fr)\", style_gap: \"1.5rem\", style_padding: \"2rem\") {\n  view(class: \"feature\", style_padding: \"1.5rem\", style_border: \"1px solid #e2e8f0\", style_border_radius: \"12px\") {\n    h3 \"Feature one\"\n    text \"Explain the benefit in one line.\"\n  }\n  view(class: \"feature\", style_padding: \"1.5rem\", style_border: \"1px solid #e2e8f0\", style_border_radius: \"12px\") {\n    h3 \"Feature two\"\n    text \"Explain the benefit in one line.\"\n  }\n  view(class: \"feature\", style_padding: \"1.5rem\", style_border: \"1px solid #e2e8f0\", style_border_radius: \"12px\") {\n    h3 \"Feature three\"\n    text \"Explain the benefit in one line.\"\n  }\n}",
    },
    Snippet {
        name: "Nav bar",
        source: "nav(class: \"navbar\", style_display: \"flex\", style_align_items: \"center\", style_justify_content: \"space-between\", style_padding: \"1rem 2rem\", style_border_bottom: \"1px solid #e2e8f0\") {\n  text(class: \"brand\", style_font_weight: \"700\") \"Brand\"\n  view(class: \"links\", style_display: \"flex\", style_gap: \"1rem\") {\n    link(href: \"#\") \"Home\"\n    link(href: \"#\") \"Features\"\n    link(href: \"#\") \"Pricing\"\n  }\n}",
    },
    Snippet {
        name: "Pricing card",
        source: "view(class: \"pricing\", style_max_width: \"22rem\", style_margin: \"0 auto\", style_padding: \"2rem\", style_border: \"1px solid #e2e8f0\", style_border_radius: \"12px\", style_text_align: \"center\") {\n  h3 \"Pro plan\"\n  text(class: \"price\", style_font_size: \"2rem\", style_font_weight: \"700\") \"$29/mo\"\n  list {\n    item \"Everything in Starter\"\n    item \"Priority support\"\n    item \"Unlimited pages\"\n  }\n  btn(class: \"btn-primary\", style_padding: \"0.75rem 1.5rem\", style_border_radius: \"8px\", style_background: \"#3b82f6\", style_color: \"#fff\", style_border: \"none\") \"Choose Pro\"\n}",
    },
    Snippet {
        name: "Contact form",
        source: "form(action: \"/api/contact\", result: \"contactResult\", class: \"contact\", style_max_width: \"24rem\", style_margin: \"0 auto\", style_padding: \"2rem\", style_border: \"1px solid #e2e8f0\", style_border_radius: \"12px\") {\n  field(label: \"Name\", name: \"name\")\n  field(label: \"Email\", name: \"email\", type: \"email\")\n  field(label: \"Message\", name: \"message\", type: \"textarea\")\n  btn \"Send\"\n}",
    },
    Snippet {
        name: "Footer bar",
        source: "footer(class: \"footer\", style_padding: \"2rem\", style_text_align: \"center\", style_border_top: \"1px solid #e2e8f0\", style_color: \"#64748b\") {\n  text \"c 2026 Your Company. All rights reserved.\"\n}",
    },
    Snippet {
        name: "CTA banner",
        source: "view(class: \"cta\", style_padding: \"3rem 2rem\", style_text_align: \"center\", style_background: \"#1e293b\", style_color: \"#f8fafc\") {\n  h2 \"Ready to start?\"\n  text \"Join thousands of builders shipping faster.\"\n  btn(class: \"btn-primary\", style_padding: \"0.75rem 1.5rem\", style_border_radius: \"8px\", style_background: \"#10b981\", style_color: \"#fff\", style_border: \"none\") \"Sign up free\"\n}",
    },
    Snippet {
        name: "Image + text",
        source: "view(class: \"media-block\", style_display: \"flex\", style_gap: \"2rem\", style_align_items: \"center\", style_padding: \"2rem\") {\n  image(src: \"assets/photo.jpg\", alt: \"Describe the photo\", class: \"photo\", style_max_width: \"40%\", style_border_radius: \"12px\")\n  view(class: \"copy\") {\n    h3 \"A caption that explains\"\n    text \"Two or three sentences that give the image context.\"\n  }\n}",
    },
];

/// The TS `libraryCategoryOf` bucket (regex order: nav/footer, form,
/// pricing/cta/hero, else Content).
pub fn library_category_of(name: &str) -> &'static str {
    let lowered = name.to_ascii_lowercase();
    if lowered.contains("nav") || lowered.contains("footer") {
        return "Layout";
    }
    if lowered.contains("form") {
        return "Forms";
    }
    if lowered.contains("pricing") || lowered.contains("cta") || lowered.contains("hero") {
        return "Marketing";
    }
    "Content"
}

/// The library entry by name (the POST lookup).
pub fn snippet_by_name(name: &str) -> Option<&'static Snippet> {
    LIBRARY.iter().find(|s| s.name == name)
}
