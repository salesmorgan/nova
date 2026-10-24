/**
 * The fixed theme presets. Each preset is a pair of palettes: the same design
 * language in light and dark, so switching the mode never changes the brand.
 *
 * A preset is inert data: the compiler turns it into CSS variables, and a
 * project's `themeTokens` override the preset's colours one by one.
 */

export type NovaThemeMode = "light" | "dark" | "system";

export interface NovaThemePalette {
  primaryColor: string;
  secondaryColor: string;
  accentColor: string;
  backgroundColor: string;
  surfaceColor: string;
  textColor: string;
  borderColor: string;
  mutedColor: string;
  onPrimaryColor: string;
}

export interface NovaThemePreset {
  /** The stable identifier written to `settings.themePreset`. */
  name: string;
  /** The name the Studio shows. */
  label: string;
  /** What the preset is for, in one line. */
  description: string;
  light: NovaThemePalette;
  dark: NovaThemePalette;
}

export const NOVA_THEME_PRESETS: readonly NovaThemePreset[] = Object.freeze([
  {
    name: "midnight",
    label: "Midnight",
    description: "The Nova default: deep navy with a cyan accent.",
    light: {
      primaryColor: "#0284c7",
      secondaryColor: "#6366f1",
      accentColor: "#f59e0b",
      backgroundColor: "#f8fafc",
      surfaceColor: "#ffffff",
      textColor: "#0f172a",
      borderColor: "#e2e8f0",
      mutedColor: "#64748b",
      onPrimaryColor: "#ffffff",
    },
    dark: {
      primaryColor: "#38bdf8",
      secondaryColor: "#818cf8",
      accentColor: "#ec4899",
      backgroundColor: "#0f172a",
      surfaceColor: "#1e293b",
      textColor: "#f8fafc",
      borderColor: "#334155",
      mutedColor: "#94a3b8",
      onPrimaryColor: "#0f172a",
    },
  },
  {
    name: "ocean",
    label: "Ocean",
    description: "Cool cyan and teal on a deep sea-blue background.",
    light: {
      primaryColor: "#0369a1",
      secondaryColor: "#0284c7",
      accentColor: "#0d9488",
      backgroundColor: "#f0f9ff",
      surfaceColor: "#ffffff",
      textColor: "#0c4a6e",
      borderColor: "#bae6fd",
      mutedColor: "#0369a1",
      onPrimaryColor: "#ffffff",
    },
    dark: {
      primaryColor: "#22d3ee",
      secondaryColor: "#38bdf8",
      accentColor: "#2dd4bf",
      backgroundColor: "#082f49",
      surfaceColor: "#0c4a6e",
      textColor: "#ecfeff",
      borderColor: "#155e75",
      mutedColor: "#7dd3fc",
      onPrimaryColor: "#082f49",
    },
  },
  {
    name: "forest",
    label: "Forest",
    description: "Emerald and lime on a quiet, natural dark green.",
    light: {
      primaryColor: "#047857",
      secondaryColor: "#4d7c0f",
      accentColor: "#b45309",
      backgroundColor: "#f0fdf4",
      surfaceColor: "#ffffff",
      textColor: "#14532d",
      borderColor: "#bbf7d0",
      mutedColor: "#3f6212",
      onPrimaryColor: "#ffffff",
    },
    dark: {
      primaryColor: "#34d399",
      secondaryColor: "#a3e635",
      accentColor: "#fbbf24",
      backgroundColor: "#0b1f16",
      surfaceColor: "#132e22",
      textColor: "#ecfdf5",
      borderColor: "#1f4d38",
      mutedColor: "#86efac",
      onPrimaryColor: "#0b1f16",
    },
  },
  {
    name: "sunset",
    label: "Sunset",
    description: "Warm orange and rose, with a gold accent.",
    light: {
      primaryColor: "#c2410c",
      secondaryColor: "#be185d",
      accentColor: "#a16207",
      backgroundColor: "#fff7ed",
      surfaceColor: "#ffffff",
      textColor: "#431407",
      borderColor: "#fed7aa",
      mutedColor: "#9a3412",
      onPrimaryColor: "#ffffff",
    },
    dark: {
      primaryColor: "#fb923c",
      secondaryColor: "#f472b6",
      accentColor: "#facc15",
      backgroundColor: "#1c1017",
      surfaceColor: "#2b1a24",
      textColor: "#fff7ed",
      borderColor: "#5b2d3e",
      mutedColor: "#fdba74",
      onPrimaryColor: "#1c1017",
    },
  },
  {
    name: "mono",
    label: "Mono",
    description: "A neutral greyscale preset for content-first pages.",
    light: {
      primaryColor: "#171717",
      secondaryColor: "#525252",
      accentColor: "#737373",
      backgroundColor: "#fafafa",
      surfaceColor: "#ffffff",
      textColor: "#171717",
      borderColor: "#e5e5e5",
      mutedColor: "#737373",
      onPrimaryColor: "#ffffff",
    },
    dark: {
      primaryColor: "#e5e5e5",
      secondaryColor: "#a3a3a3",
      accentColor: "#737373",
      backgroundColor: "#0a0a0a",
      surfaceColor: "#171717",
      textColor: "#fafafa",
      borderColor: "#262626",
      mutedColor: "#a3a3a3",
      onPrimaryColor: "#0a0a0a",
    },
  },
]);

export const NOVA_THEME_PRESET_NAMES: readonly string[] = Object.freeze(
  NOVA_THEME_PRESETS.map((preset) => preset.name)
);

export function resolveNovaThemePreset(name: string | undefined | null): NovaThemePreset | undefined {
  if (!name || typeof name !== "string") return undefined;
  return NOVA_THEME_PRESETS.find((preset) => preset.name === name.trim());
}
