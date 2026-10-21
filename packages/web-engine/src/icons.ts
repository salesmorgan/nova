/**
 * The Nova icon set (F-39).
 *
 * A small, curated set of icons, drawn on a 24x24 grid with a 2px stroke, so
 * they sit together as one family. They are inlined into the page: an icon
 * is not a request, and an icon that renders before the CSS does not flicker.
 *
 * The paths are authored for this project - a deliberately small set beats a
 * big one that nobody uses.
 */

export interface NovaIcon {
  /** The name the author writes: `icon(name: "check")`. */
  name: string;
  /** The path data, on a 24x24 grid. */
  path?: string;
  /** A second path, for the icons that need one. */
  path2?: string;
  /** A third path, for the icons that need one. */
  path3?: string;
  /** A circle, for the icons that need one (the dot, the user, the clock). */
  circle?: { cx: number; cy: number; r: number };
  /** A line, for the icons that need one. */
  line?: { x1: number; y1: number; x2: number; y2: number };
  /** A second line. */
  line2?: { x1: number; y1: number; x2: number; y2: number };
  /** A third line. */
  line3?: { x1: number; y1: number; x2: number; y2: number };
}

export const NOVA_ICONS: NovaIcon[] = [
  { name: "check", path: "M4 12.5 L9 17.5 L20 6.5" },
  { name: "plus", path: "M12 5 L12 19", line: { x1: 5, y1: 12, x2: 19, y2: 12 } },
  { name: "close", path: "M6 6 L18 18", line: { x1: 18, y1: 6, x2: 6, y2: 18 } },
  { name: "menu", path: "M4 7 L20 7", line: { x1: 4, y1: 12, x2: 20, y2: 12 }, line2: { x1: 4, y1: 17, x2: 20, y2: 17 } },
  { name: "search", circle: { cx: 11, cy: 11, r: 6 }, line: { x1: 15.5, y1: 15.5, x2: 20, y2: 20 } },
  { name: "home", path: "M4 11 L12 4 L20 11", path2: "M6.5 9.5 L6.5 20 L17.5 20 L17.5 9.5" },
  { name: "user", circle: { cx: 12, cy: 8, r: 3.5 }, path: "M5 20 C5 16, 19 16, 19 20" },
  { name: "star", path: "M12 4 L14.6 9.3 L20.3 10 L16.2 14 L17.3 19.7 L12 17 L6.7 19.7 L7.8 14 L3.7 10 L9.4 9.3 Z" },
  { name: "heart", path: "M12 20 C4 14.5, 4 8.5, 7.5 6.5 C10 5.2, 12 7, 12 9 C12 7, 14 5.2, 16.5 6.5 C20 8.5, 20 14.5, 12 20 Z" },
  { name: "bell", path: "M6 17 C7.5 15, 7.5 12, 7.5 9.5 C7.5 6.7, 9.5 4.5, 12 4.5 C14.5 4.5, 16.5 6.7, 16.5 9.5 C16.5 12, 16.5 15, 18 17 Z", line: { x1: 10, y1: 19.5, x2: 14, y2: 19.5 } },
  { name: "calendar", path: "M4 8 L20 8 L20 20 L4 20 Z", line: { x1: 8, y1: 4, x2: 8, y2: 8 }, line2: { x1: 16, y1: 4, x2: 16, y2: 8 }, line3: { x1: 4, y1: 12, x2: 20, y2: 12 } },
  { name: "clock", circle: { cx: 12, cy: 12, r: 8 }, path: "M12 8 L12 12 L15 14" },
  { name: "trash", path: "M5 7 L19 7", path2: "M7 7 L7 20 L17 20 L17 7", line: { x1: 10, y1: 4, x2: 14, y2: 4 } },
  { name: "download", path: "M12 4 L12 15", path2: "M7 11 L12 16 L17 11", path3: "M5 20 L19 20" },
  { name: "upload", path: "M12 16 L12 5", path2: "M7 9 L12 4 L17 9", path3: "M5 20 L19 20" },
  { name: "eye", path: "M2.5 12 C5 8, 19 8, 21.5 12 C19 16, 5 16, 2.5 12 Z", circle: { cx: 12, cy: 12, r: 2.5 } },
  { name: "lock", path: "M6 11 L18 11 L18 20 L6 20 Z", path2: "M8.5 11 L8.5 8 C8.5 5.8, 15.5 5.8, 15.5 8 L15.5 11" },
  { name: "mail", path: "M3 6 L21 6 L21 18 L3 18 Z", path2: "M3 7 L12 13.5 L21 7" },
  { name: "folder", path: "M3 6 L10 6 L12 9 L21 9 L21 19 L3 19 Z" },
  { name: "file", path: "M6 3 L14 3 L18 7 L18 21 L6 21 Z", path2: "M14 3 L14 7 L18 7" },
  { name: "chevron-down", path: "M6 9.5 L12 15.5 L18 9.5" },
  { name: "chevron-right", path: "M9.5 6 L15.5 12 L9.5 18" },
  { name: "external", path: "M14 4 L20 4 L20 10", path2: "M20 4 L11 13", path3: "M18 14 L18 20 L4 20 L4 6 L10 6" },
  { name: "info", circle: { cx: 12, cy: 12, r: 8 }, path: "M12 11 L12 16.5", line: { x1: 12, y1: 7.5, x2: 12, y2: 8.2 } },
  { name: "warning", path: "M12 4 L21 20 L3 20 Z", path2: "M12 10 L12 14.5", line: { x1: 12, y1: 17, x2: 12, y2: 17.7 } },
];

const BY_NAME = new Map(NOVA_ICONS.map((icon) => [icon.name, icon] as [string, NovaIcon]));

/** The icon with this name, or undefined when the name is unknown. */
export function findNovaIcon(name: string): NovaIcon | undefined {
  return BY_NAME.get(String(name || "").trim().toLowerCase());
}

/** Every icon name, sorted - the Studio offers them in a picker. */
export function novaIconNames(): string[] {
  return NOVA_ICONS.map((icon) => icon.name).sort();
}
