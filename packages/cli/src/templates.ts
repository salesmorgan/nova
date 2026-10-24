/**
 * The `nova new`/`nova init --template` starter pages (the day-one experience).
 *
 * Every template deliberately uses the easy syntax — the bare auto-entry (no
 * `component` wrapper), positional content (`text "Hello"`), the short
 * aliases (`btn`, `h1`) and the `=` attribute separator — so the first page a
 * user reads shows the language at its simplest.
 */

export const TEMPLATE_NAMES = ["classic", "blank", "landing", "blog"] as const;
export type TemplateName = (typeof TEMPLATE_NAMES)[number];

export function isTemplateName(value: string): value is TemplateName {
  return (TEMPLATE_NAMES as readonly string[]).includes(value);
}

export function templateSource(template: TemplateName): string | undefined {
  switch (template) {
    case "classic":
      // The original sample kept for compatibility; `nova init` (without
      // --template) still emits exactly this.
      return `// Nova Component
component App {
  state count = 0
  render {
    view(class: "app-container") {
      text(content: "Hello from Nova Platform!")
      text(content: "Count: {count}")
      button(label: "Increment", onClick: "count++")
    }
  }
}
`;
    case "blank":
      // Bare entry: index.nv holds the page content itself.
      return `// Edit src/index.nv — this file IS the page (no wrapper needed).
view(class: "app-container") {
  text "Hello from Nova Platform!"
  btn "Get started"
}
`;
    case "landing":
      return `// A landing page in the bare entry: index.nv is the whole page.
// Styling is structured: style_<property> attributes on any element.
view(class: "page", style_min_height: "100vh", style_display: "flex", style_flex_direction: "column", style_font_family: "system-ui, sans-serif") {
  view(class: "hero", style_padding: "4rem 2rem", style_text_align: "center", style_background: "linear-gradient(160deg, #0f172a, #1e293b)", style_color: "#f8fafc") {
    h1 "Ship your site today"
    text "Nova turns simple markup into a fast static site."
    btn "Get started"
  }
  view(class: "features", style_display: "grid", style_grid_template_columns: "repeat(3, 1fr)", style_gap: "1.5rem", style_padding: "2rem", style_max_width: "60rem", style_margin: "0 auto") {
    view(class: "feature", style_padding: "1.5rem", style_border: "1px solid #e2e8f0", style_border_radius: "12px") {
      h3 "Write simple"
      text "No TypeScript, no build config. Just markup."
    }
    view(class: "feature", style_padding: "1.5rem", style_border: "1px solid #e2e8f0", style_border_radius: "12px") {
      h3 "See it live"
      text "The dev server hot-reloads as you type."
    }
    view(class: "feature", style_padding: "1.5rem", style_border: "1px solid #e2e8f0", style_border_radius: "12px") {
      h3 "Deploy anywhere"
      text "The output is plain static HTML and CSS."
    }
  }
}
`;
    case "blog":
      return `// A blog front page. Posts live in data (state posts = load("/api/posts")) -
// here two static cards to start; swap them for a loop when your data exists.
view(class: "page", style_font_family: "system-ui, sans-serif", style_max_width: "40rem", style_margin: "0 auto", style_padding: "2rem") {
  h1 "My Blog"
  view(class: "post-card", style_padding: "1.25rem", style_margin: "1rem 0", style_border: "1px solid #e2e8f0", style_border_radius: "12px") {
    h3 "Welcome to Nova"
    text "Your first post."
    text(class: "date", style_font_size: "0.85rem", style_opacity: "0.7") "2026-10-23"
  }
  view(class: "post-card", style_padding: "1.25rem", style_margin: "1rem 0", style_border: "1px solid #e2e8f0", style_border_radius: "12px") {
    h3 "Why static"
    text "Fast pages, simple hosting."
    text(class: "date", style_font_size: "0.85rem", style_opacity: "0.7") "2026-10-20"
  }
}
`;
  }
}
