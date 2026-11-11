/**
 * @nova/project-model
 * Implements the Unified Project Model, Document Structure, Stable Identities,
 * Atomic Document Operations, and In-Memory Reversible History.
 * Reference: Section 4 & 12 of Complete_Architecture_for_Your_Own_Technology_Stack.pdf
 */

import { CancellationToken } from "@nova/core";
import { Diagnostic, DiagnosticCodes } from "@nova/diagnostics";
import type { MotionDocument } from "@nova/motion";
import { resolveNovaThemePreset } from "./theme-presets.js";

export interface NovaThemeAnimationConfig {
  enabled?: boolean;
  type?: "liquid-mesh" | "aurora-flow" | "gradient-shift" | "pulse-glow" | "none";
  speed?: number; // duration in seconds (e.g. 10s)
  fluidity?: number; // viscosity/blur scale (e.g. 40px)
}

/**
 * A gradient. The colours are given in order, so a designer can pick as many
 * stops as they like; the compiler builds the CSS, so a stop can never break
 * out of the declaration.
 */
export interface NovaGradientToken {
  /** The colour stops, in order. Two or more. */
  colors: string[];
  /** The angle, in degrees. A linear gradient only. */
  angle?: number;
  /** The kind of gradient. */
  type?: "linear" | "radial";
}

export interface NovaThemeTokens {
  primaryColor?: string;
  secondaryColor?: string;
  accentColor?: string;
  backgroundColor?: string;
  surfaceColor?: string;
  textColor?: string;
  borderColor?: string;
  mutedColor?: string;
  /** The text/icon colour on a primary-coloured surface. */
  onPrimaryColor?: string;
  borderRadius?: string;
  /** The page's gradient. */
  gradient?: NovaGradientToken;
  animation?: NovaThemeAnimationConfig;
}

/**
 * An external library injected into every page: a `<script>` the compiler
 * emits before the page's own runtime. The source is either an https URL
 * (a CDN library) or a root-relative project path. This is how a Nova page
 * uses the frontend ecosystem - Chart.js, Stripe.js, a maps widget - without
 * Nova bundling it.
 */
export interface NovaScriptSpec {
  /** An https URL or a root-relative project path (`/libs/chart.umd.js`). */
  src: string;
  /** Where the tag is emitted. Defaults to "head". */
  placement?: "head" | "body";
  /** Emit the `async` attribute. */
  async?: boolean;
  /** Emit the `defer` attribute (meaningless with `async`). */
  defer?: boolean;
  /** Optional Subresource Integrity hash for a CDN file. */
  integrity?: string;
  /** Optional crossorigin attribute (`anonymous` or `use-credentials`). */
  crossorigin?: string;
}

/**
 * A self-hosted font file. Nova does not fetch fonts from a CDN: the file
 * lives in the project's assets, so the page asks for it from its own origin
 * and nothing about the user leaks to a third party.
 */
export interface NovaFontSpec {
  /** The family name, as it is used in the CSS. */
  family: string;
  /** The project-relative path of the font file (a woff2). */
  source: string;
  /** The weights the file covers. A variable font covers them all. */
  weights?: number[];
  /** The style the file covers. */
  style?: "normal" | "italic";
  /** The font-display strategy. Defaults to "swap". */
  display?: "auto" | "block" | "swap" | "fallback" | "optional";
  /**
   * The font's vertical metrics (read once at `nova fonts add` time), which
   * power the metric-adjusted fallback @font-face — the no-layout-shift
   * swap. Absent when the metrics could not be read.
   */
  metrics?: {
    unitsPerEm: number;
    ascent: number;
    descent: number;
    lineGap: number;
    capHeight: number;
  };
}

/**
 * A shared store: state that outlives any one component and that every
 * component in the app can read and write.
 */
export interface NovaStoreSpec {
  /** The initial value. */
  value?: string | number | boolean;
  /**
   * A data source. A store that loads keeps the same shape a data source
   * has: { loading, data, error }.
   */
  load?: string;
}

export interface NovaProjectManifest {
  name: string;
  version: string;
  schemaVersion: number;
  entry: string;
  routes?: Record<string, string>;
  /**
   * The layout component of a route: the route's content goes into the
   * layout's default slot, so the chrome (a header, a navigation) is written
   * once and shared by every route.
   */
  routeLayouts?: Record<string, string>;
  /** Project-level motion document (animation definitions consumed by the renderer). */
  motion?: MotionDocument;
  /**
   * The shared stores. They live in the manifest because they have to
   * outlive any component: a route is a component, and a cart cannot die
   * with the page it is shown on.
   */
  stores?: Record<string, NovaStoreSpec>;
  /**
   * The packages the project depends on, installed with `nova add`.
   * The key is the package name, the value the version spec that was asked for.
   */
  packages?: Record<string, string>;
  /**
   * The API contract: the file that says what each endpoint returns.
   * It is generated from the backend's OpenAPI document with
   * `nova contract generate`, and the runtime checks every answer against it.
   * The path is relative to the project root.
   */
  contract?: string;
  /**
   * The real-time streams: SSE endpoints whose events invalidate the
   * queries they name, so the page refreshes itself.
   */
  realtime?: {
    streams?: Array<{
      /** The SSE endpoint. */
      url: string;
      /** The queries an event invalidates when the event does not name them. */
      invalidates?: string[];
    }>;
  };
  settings?: {
    theme?: string;
    /** A fixed theme preset: `midnight`, `ocean`, `forest`, `sunset` or `mono`. */
    themePreset?: string;
    themeTokens?: NovaThemeTokens;
    /**
     * The self-hosted fonts. The first one is the page's font; the rest are
     * available to the CSS.
     */
    fonts?: NovaFontSpec[];
    /**
     * External libraries injected into every page (F-81): one `<script>` per
     * entry, before the page's own runtime. The origins a CDN script loads
     * from must also be declared in `settings.csp.scriptSrc`.
     */
    scripts?: NovaScriptSpec[];
    /**
     * F-67 v1: session replay. Enabled pages record a consented, PII-safe
     * interaction stream (clicks with a CSS path, masked input, navigations,
     * state notices, frontend errors) to the observability API. The runtime
     * never records before the visitor granted consent.
     */
    replay?: {
      /** Replay recording is off unless this is explicitly true. */
      enabled?: boolean;
      /** The events the client is allowed to buffer before it uploads. */
      maxEvents?: number;
    };
    targetBrowsers?: string[];
    mediaOptimization?: boolean;
    /**
     * The origins the compiled page may talk to.
     *
     * The preview is served with a content security policy whose
     * `connect-src` is `'self'` - so a page that calls an API of its own
     * (a CMS, a backend) is blocked by default. A project declares the
     * origins it needs here; nothing else is allowed.
     */
    csp?: {
      /** The origins the page may fetch from (`connect-src`). */
      connectSrc?: string[];
      /** The origins the page may load images from (`img-src`). */
      imgSrc?: string[];
      /** The origins the page may load media from (`media-src`). */
      mediaSrc?: string[];
      /** The origins the page may load fonts from (`font-src`). */
      fontSrc?: string[];
      /** The hosts the page may load scripts from (`script-src`): the CDN origins of the external libraries. */
      scriptSrc?: string[];
    };
  };
}

export interface ManifestValidationResult {
  valid: boolean;
  manifest?: NovaProjectManifest;
  diagnostics: Diagnostic[];
}

export function validateProjectManifest(
  rawJson: unknown,
  manifestUri = "nova.project.json",
  projectRevision = 1
): ManifestValidationResult {
  const diagnostics: Diagnostic[] = [];

  if (!rawJson || typeof rawJson !== "object" || Array.isArray(rawJson)) {
    diagnostics.push({
      id: `diag-manifest-not-object`,
      code: DiagnosticCodes.PROJ_MALFORMED_FORMAT,
      severity: "error",
      impact: "blocking",
      recovery: "needs-user-action",
      origin: "nova-project-model",
      title: "Malformed project manifest",
      message: "Project manifest 'nova.project.json' must be a valid JSON object.",
      fingerprint: `fp:${DiagnosticCodes.PROJ_MALFORMED_FORMAT}:${manifestUri}:root`,
      projectRevision,
      primary: { uri: manifestUri, start: 0, end: 0 },
    });
    return { valid: false, diagnostics };
  }

  const obj = rawJson as Record<string, unknown>;

  // 1. Validate name
  if (typeof obj.name !== "string" || obj.name.trim().length === 0) {
    diagnostics.push({
      id: `diag-manifest-name`,
      code: DiagnosticCodes.PROJ_INVALID_CONFIG,
      severity: "error",
      impact: "blocking",
      recovery: "needs-user-action",
      origin: "nova-project-model",
      title: "Invalid project name",
      message: "Manifest 'name' must be a non-empty string.",
      fingerprint: `fp:${DiagnosticCodes.PROJ_INVALID_CONFIG}:${manifestUri}:name`,
      projectRevision,
      primary: { uri: manifestUri, start: 0, end: 0 },
    });
  } else if (!/^[a-zA-Z0-9_\-\.\s]+$/.test(obj.name.trim())) {
    diagnostics.push({
      id: `diag-manifest-name-chars`,
      code: DiagnosticCodes.PROJ_INVALID_CONFIG,
      severity: "error",
      impact: "blocking",
      recovery: "needs-user-action",
      origin: "nova-project-model",
      title: "Invalid project name characters",
      message: "Manifest 'name' contains illegal characters.",
      fingerprint: `fp:${DiagnosticCodes.PROJ_INVALID_CONFIG}:${manifestUri}:name-chars`,
      projectRevision,
      primary: { uri: manifestUri, start: 0, end: 0 },
    });
  }

  // 2. Validate version
  if (typeof obj.version !== "string" || !/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(obj.version.trim())) {
    diagnostics.push({
      id: `diag-manifest-version`,
      code: DiagnosticCodes.PROJ_INVALID_CONFIG,
      severity: "error",
      impact: "blocking",
      recovery: "needs-user-action",
      origin: "nova-project-model",
      title: "Invalid project version",
      message: "Manifest 'version' must follow semantic versioning (e.g. '0.1.0').",
      fingerprint: `fp:${DiagnosticCodes.PROJ_INVALID_CONFIG}:${manifestUri}:version`,
      projectRevision,
      primary: { uri: manifestUri, start: 0, end: 0 },
    });
  }

  // 3. Validate schemaVersion
  if (typeof obj.schemaVersion !== "number" || obj.schemaVersion !== 1) {
    diagnostics.push({
      id: `diag-manifest-schema-version`,
      code: DiagnosticCodes.PROJ_INVALID_CONFIG,
      severity: "error",
      impact: "blocking",
      recovery: "needs-user-action",
      origin: "nova-project-model",
      title: "Unsupported schemaVersion",
      message: `Unsupported or invalid schemaVersion '${String(obj.schemaVersion)}'. Supported schemaVersion is 1.`,
      fingerprint: `fp:${DiagnosticCodes.PROJ_INVALID_CONFIG}:${manifestUri}:schemaVersion`,
      projectRevision,
      primary: { uri: manifestUri, start: 0, end: 0 },
    });
  }

  // 4. Validate entry
  if (typeof obj.entry !== "string" || obj.entry.trim().length === 0) {
    diagnostics.push({
      id: `diag-manifest-entry`,
      code: DiagnosticCodes.PROJ_INVALID_CONFIG,
      severity: "error",
      impact: "blocking",
      recovery: "needs-user-action",
      origin: "nova-project-model",
      title: "Invalid entry path",
      message: "Manifest 'entry' must be a relative path to a .nv file (e.g. 'src/index.nv').",
      fingerprint: `fp:${DiagnosticCodes.PROJ_INVALID_CONFIG}:${manifestUri}:entry`,
      projectRevision,
      primary: { uri: manifestUri, start: 0, end: 0 },
    });
  } else {
    const entryTrimmed = obj.entry.trim();
    if (!entryTrimmed.endsWith(".nv")) {
      diagnostics.push({
        id: `diag-manifest-entry-ext`,
        code: DiagnosticCodes.PROJ_INVALID_CONFIG,
        severity: "error",
        impact: "blocking",
        recovery: "needs-user-action",
        origin: "nova-project-model",
        title: "Invalid entry file extension",
        message: "Manifest 'entry' must end with '.nv'.",
        fingerprint: `fp:${DiagnosticCodes.PROJ_INVALID_CONFIG}:${manifestUri}:entry-ext`,
        projectRevision,
        primary: { uri: manifestUri, start: 0, end: 0 },
      });
    }
    // Path traversal check
    if (
      entryTrimmed.startsWith("/") ||
      entryTrimmed.startsWith("\\") ||
      entryTrimmed.includes("..") ||
      /^[a-zA-Z]:/.test(entryTrimmed)
    ) {
      diagnostics.push({
        id: `diag-manifest-entry-traversal`,
        code: DiagnosticCodes.PROJ_INVALID_CONFIG,
        severity: "error",
        impact: "blocking",
        recovery: "needs-user-action",
        origin: "nova-project-model",
        title: "Entry escapes project root",
        message: "Manifest 'entry' cannot be absolute or traverse outside the project directory.",
        fingerprint: `fp:${DiagnosticCodes.PROJ_INVALID_CONFIG}:${manifestUri}:entry-traversal`,
        projectRevision,
        primary: { uri: manifestUri, start: 0, end: 0 },
      });
    }
  }

  // 5. Settings validation
  if (obj.settings !== undefined) {
    if (typeof obj.settings !== "object" || obj.settings === null || Array.isArray(obj.settings)) {
      diagnostics.push({
        id: `diag-manifest-settings`,
        code: DiagnosticCodes.PROJ_INVALID_CONFIG,
        severity: "error",
        impact: "blocking",
        recovery: "needs-user-action",
        origin: "nova-project-model",
        title: "Invalid settings block",
        message: "Manifest 'settings' must be an object.",
        fingerprint: `fp:${DiagnosticCodes.PROJ_INVALID_CONFIG}:${manifestUri}:settings`,
        projectRevision,
        primary: { uri: manifestUri, start: 0, end: 0 },
      });
    } else {
      const s = obj.settings as Record<string, unknown>;

      // Validate theme
      if (s.theme !== undefined) {
        if (typeof s.theme !== "string" || s.theme.trim().length === 0) {
          diagnostics.push({
            id: `diag-manifest-settings-theme`,
            code: DiagnosticCodes.PROJ_INVALID_CONFIG,
            severity: "error",
            impact: "blocking",
            recovery: "needs-user-action",
            origin: "nova-project-model",
            title: "Invalid setting 'theme'",
            message: "Setting 'theme' must be a non-empty string.",
            fingerprint: `fp:${DiagnosticCodes.PROJ_INVALID_CONFIG}:${manifestUri}:settings:theme`,
            projectRevision,
            primary: { uri: manifestUri, start: 0, end: 0 },
          });
        }
      }

      // Validate the content security policy origins.
      if (s.csp !== undefined) {
        if (typeof s.csp !== "object" || s.csp === null || Array.isArray(s.csp)) {
          diagnostics.push({
            id: `diag-manifest-settings-csp`,
            code: DiagnosticCodes.PROJ_INVALID_CONFIG,
            severity: "error",
            impact: "blocking",
            recovery: "needs-user-action",
            origin: "nova-project-model",
            title: "Invalid setting 'csp'",
            message: `Setting 'csp' must be an object.`,
            fingerprint: `fp:${DiagnosticCodes.PROJ_INVALID_CONFIG}:${manifestUri}:settings:csp`,
            projectRevision,
            primary: { uri: manifestUri, start: 0, end: 0 },
          });
        } else {
          const csp = s.csp as Record<string, unknown>;
          for (const key of ["connectSrc", "imgSrc", "mediaSrc", "fontSrc", "scriptSrc"]) {
            const list = csp[key];
            if (list === undefined) continue;
            if (
              !Array.isArray(list) ||
              !list.every((origin) => typeof origin === "string" && origin.trim().length > 0)
            ) {
              diagnostics.push({
                id: `diag-manifest-settings-csp-${key}`,
                code: DiagnosticCodes.PROJ_INVALID_CONFIG,
                severity: "error",
                impact: "blocking",
                recovery: "needs-user-action",
                origin: "nova-project-model",
                title: "Invalid content security policy origins",
                message: `Setting 'csp.${key}' must be an array of non-empty strings.`,
                fingerprint: `fp:${DiagnosticCodes.PROJ_INVALID_CONFIG}:${manifestUri}:settings:csp:${key}`,
                projectRevision,
                primary: { uri: manifestUri, start: 0, end: 0 },
              });
            }
          }
        }
      }

      // Validate targetBrowsers
      if (s.targetBrowsers !== undefined) {
        if (
          !Array.isArray(s.targetBrowsers) ||
          !s.targetBrowsers.every((b) => typeof b === "string" && b.trim().length > 0)
        ) {
          diagnostics.push({
            id: `diag-manifest-settings-browsers`,
            code: DiagnosticCodes.PROJ_INVALID_CONFIG,
            severity: "error",
            impact: "blocking",
            recovery: "needs-user-action",
            origin: "nova-project-model",
            title: "Invalid setting 'targetBrowsers'",
            message: "Setting 'targetBrowsers' must be an array of non-empty strings.",
            fingerprint: `fp:${DiagnosticCodes.PROJ_INVALID_CONFIG}:${manifestUri}:settings:targetBrowsers`,
            projectRevision,
            primary: { uri: manifestUri, start: 0, end: 0 },
          });
        }
      }

      // Validate mediaOptimization
      if (s.mediaOptimization !== undefined) {
        if (typeof s.mediaOptimization !== "boolean") {
          diagnostics.push({
            id: `diag-manifest-settings-media`,
            code: DiagnosticCodes.PROJ_INVALID_CONFIG,
            severity: "error",
            impact: "blocking",
            recovery: "needs-user-action",
            origin: "nova-project-model",
            title: "Invalid setting 'mediaOptimization'",
            message: "Setting 'mediaOptimization' must be a boolean.",
            fingerprint: `fp:${DiagnosticCodes.PROJ_INVALID_CONFIG}:${manifestUri}:settings:mediaOptimization`,
            projectRevision,
            primary: { uri: manifestUri, start: 0, end: 0 },
          });
        }
      }

      // The gradient: at least two colour stops, and every stop has to be a
      // plain colour (the compiler builds the CSS from the parts).
      if (s.themeTokens && (s.themeTokens as any).gradient !== undefined) {
        const gradient = (s.themeTokens as any).gradient;
        const colors = gradient && Array.isArray(gradient.colors) ? gradient.colors : [];
        const colorsOk = colors.length >= 2 && colors.every((c: unknown) => typeof c === "string" && c.trim().length > 0);
        if (!colorsOk) {
          diagnostics.push({
            id: "diag-manifest-gradient",
            code: DiagnosticCodes.PROJ_INVALID_CONFIG,
            severity: "error",
            impact: "blocking",
            recovery: "needs-user-action",
            origin: "nova-project-model",
            title: "Invalid gradient",
            message: "A gradient needs at least two colours, each a plain colour value.",
            fingerprint: `fp:${DiagnosticCodes.PROJ_INVALID_CONFIG}:${manifestUri}:settings:themeTokens:gradient`,
            projectRevision,
            primary: { uri: manifestUri, start: 0, end: 0 },
          });
        }
      }

      // The self-hosted fonts.
      if (s.fonts !== undefined) {
        if (!Array.isArray(s.fonts)) {
          diagnostics.push({
            id: "diag-manifest-fonts",
            code: DiagnosticCodes.PROJ_INVALID_CONFIG,
            severity: "error",
            impact: "blocking",
            recovery: "needs-user-action",
            origin: "nova-project-model",
            title: "Invalid fonts",
            message: "Setting 'fonts' must be an array of font declarations.",
            fingerprint: `fp:${DiagnosticCodes.PROJ_INVALID_CONFIG}:${manifestUri}:settings:fonts`,
            projectRevision,
            primary: { uri: manifestUri, start: 0, end: 0 },
          });
        } else {
          s.fonts.forEach((font: any, index: number) => {
            if (!font || typeof font !== "object" || Array.isArray(font)) {
              diagnostics.push({
                id: `diag-manifest-font-${index}`,
                code: DiagnosticCodes.PROJ_INVALID_CONFIG,
                severity: "error",
                impact: "blocking",
                recovery: "needs-user-action",
                origin: "nova-project-model",
                title: "Invalid font",
                message: `Font ${index} must be an object with a 'family' and a 'source'.`,
                fingerprint: `fp:${DiagnosticCodes.PROJ_INVALID_CONFIG}:${manifestUri}:settings:fonts:${index}`,
                projectRevision,
                primary: { uri: manifestUri, start: 0, end: 0 },
              });
              return;
            }
            const family = typeof font.family === "string" ? font.family.trim() : "";
            const source = typeof font.source === "string" ? font.source.trim() : "";
            if (!family || !source) {
              diagnostics.push({
                id: `diag-manifest-font-${index}`,
                code: DiagnosticCodes.PROJ_INVALID_CONFIG,
                severity: "error",
                impact: "blocking",
                recovery: "needs-user-action",
                origin: "nova-project-model",
                title: "Invalid font",
                message: `Font ${index} needs a 'family' and a 'source'.`,
                fingerprint: `fp:${DiagnosticCodes.PROJ_INVALID_CONFIG}:${manifestUri}:settings:fonts:${index}`,
                projectRevision,
                primary: { uri: manifestUri, start: 0, end: 0 },
              });
              return;
            }
            // The source must be a project-relative path: a font is served
            // from the project's own assets, never from a remote host.
            if (/^[a-z][a-z0-9+.-]*:/i.test(source) || source.startsWith("//")) {
              diagnostics.push({
                id: `diag-manifest-font-${index}`,
                code: DiagnosticCodes.PROJ_INVALID_CONFIG,
                severity: "error",
                impact: "blocking",
                recovery: "needs-user-action",
                origin: "nova-project-model",
                title: "Invalid font source",
                message: `Font ${index} must be a project-relative path, not a URL.`,
                fingerprint: `fp:${DiagnosticCodes.PROJ_INVALID_CONFIG}:${manifestUri}:settings:fonts:${index}`,
                projectRevision,
                primary: { uri: manifestUri, start: 0, end: 0 },
              });
            }
          });
        }
      }

      // The external library scripts (F-81). A src is either an https URL
      // (a CDN) or a root-relative project path; anything else - relative
      // paths that do not start at the root, other schemes, quotes or
      // whitespace that could break the attribute - is rejected.
      if (s.scripts !== undefined) {
        if (!Array.isArray(s.scripts)) {
          diagnostics.push({
            id: "diag-manifest-scripts",
            code: DiagnosticCodes.PROJ_INVALID_CONFIG,
            severity: "error",
            impact: "blocking",
            recovery: "needs-user-action",
            origin: "nova-project-model",
            title: "Invalid scripts",
            message: "Setting 'scripts' must be an array of script declarations ({ src, placement?, async?, defer? }).",
            fingerprint: `fp:${DiagnosticCodes.PROJ_INVALID_CONFIG}:${manifestUri}:settings:scripts`,
            projectRevision,
            primary: { uri: manifestUri, start: 0, end: 0 },
          });
        } else {
          s.scripts.forEach((script: any, index: number) => {
            const invalid = (message: string) => {
              diagnostics.push({
                id: `diag-manifest-script-${index}`,
                code: DiagnosticCodes.PROJ_INVALID_CONFIG,
                severity: "error",
                impact: "blocking",
                recovery: "needs-user-action",
                origin: "nova-project-model",
                title: "Invalid script",
                message,
                fingerprint: `fp:${DiagnosticCodes.PROJ_INVALID_CONFIG}:${manifestUri}:settings:scripts:${index}`,
                projectRevision,
                primary: { uri: manifestUri, start: 0, end: 0 },
              });
            };
            if (!script || typeof script !== "object" || Array.isArray(script)) {
              invalid(`Script ${index} must be an object with a 'src'.`);
              return;
            }
            const src = typeof script.src === "string" ? script.src.trim() : "";
            if (!src) {
              invalid(`Script ${index} needs a 'src'.`);
              return;
            }
            const isHttps = /^https:\/\/[^\s"'<>]+$/.test(src);
            const isProjectPath = /^\/[A-Za-z0-9._\/-]+$/.test(src);
            if (!isHttps && !isProjectPath) {
              invalid(
                `Script ${index} src must be an https URL or a root-relative path ('/libs/app.js'); got '${src}'.`
              );
              return;
            }
            if (
              script.placement !== undefined &&
              script.placement !== "head" &&
              script.placement !== "body"
            ) {
              invalid(`Script ${index} placement must be 'head' or 'body'.`);
            }
            if (script.integrity !== undefined && !/^sha(256|384|512)-[A-Za-z0-9+/=]+$/.test(String(script.integrity))) {
              invalid(`Script ${index} integrity must be a valid SRI hash (sha256-, sha384- or sha512-prefixed).`);
            }
            if (
              script.crossorigin !== undefined &&
              script.crossorigin !== "anonymous" &&
              script.crossorigin !== "use-credentials"
            ) {
              invalid(`Script ${index} crossorigin must be 'anonymous' or 'use-credentials'.`);
            }
          });
        }
      }

      // F-67 v1: the replay config has to be sane, or the partial preview and
      // the deployed page would disagree on what was recorded.
      if (s.replay !== undefined) {
        const invalidReplay = (message: string, id: string): void => {
          diagnostics.push({
            id,
            code: DiagnosticCodes.PROJ_INVALID_CONFIG,
            severity: "error",
            impact: "blocking",
            recovery: "needs-user-action",
            origin: "nova-project-model",
            title: "Invalid replay configuration",
            message,
            fingerprint: `fp:${DiagnosticCodes.PROJ_INVALID_CONFIG}:${manifestUri}:settings:replay:${id}`,
            projectRevision,
            primary: { uri: manifestUri, start: 0, end: 0 },
          });
        };
        if (typeof s.replay !== "object" || Array.isArray(s.replay)) {
          invalidReplay("Setting 'replay' must be an object ({ enabled, maxEvents }).", "shape");
        } else {
          const r = s.replay as { enabled?: unknown; maxEvents?: unknown };
          if (r.enabled !== undefined && typeof r.enabled !== "boolean") {
            invalidReplay("Setting 'replay.enabled' must be a boolean.", "enabled");
          }
          if (
            r.maxEvents !== undefined &&
            (typeof r.maxEvents !== "number" || !Number.isFinite(r.maxEvents) || r.maxEvents < 1 || r.maxEvents > 400)
          ) {
            invalidReplay("Setting 'replay.maxEvents' must be a number between 1 and 400.", "max-events");
          }
        }
      }

      // The fixed theme presets. An unknown name is advisory: the compiler
      // falls back to the default palette, and a future preset stays forward
      // compatible.
      if (s.themePreset !== undefined) {
        const presetName = typeof s.themePreset === "string" ? s.themePreset.trim() : "";
        if (!presetName) {
          diagnostics.push({
            id: "diag-manifest-theme-preset",
            code: DiagnosticCodes.PROJ_INVALID_CONFIG,
            severity: "error",
            impact: "blocking",
            recovery: "needs-user-action",
            origin: "nova-project-model",
            title: "Invalid theme preset",
            message: "Setting 'themePreset' must be a non-empty preset name.",
            fingerprint: `fp:${DiagnosticCodes.PROJ_INVALID_CONFIG}:${manifestUri}:settings:themePreset`,
            projectRevision,
            primary: { uri: manifestUri, start: 0, end: 0 },
          });
        } else if (!resolveNovaThemePreset(presetName)) {
          diagnostics.push({
            id: "diag-manifest-theme-preset-unknown",
            code: DiagnosticCodes.PROJ_INVALID_CONFIG,
            severity: "warning",
            impact: "advisory",
            recovery: "continue",
            origin: "nova-project-model",
            title: "Unknown theme preset",
            message: `Unknown theme preset '${presetName}'; the default theme is used.`,
            fingerprint: `fp:${DiagnosticCodes.PROJ_INVALID_CONFIG}:${manifestUri}:settings:themePreset:${presetName}`,
            projectRevision,
            primary: { uri: manifestUri, start: 0, end: 0 },
          });
        }
      }

      // Warn on unknown fields inside settings
      const knownSettings = new Set(["theme", "themePreset", "themeTokens", "targetBrowsers", "mediaOptimization", "fonts", "replay"]);
      for (const k of Object.keys(s)) {
        if (!knownSettings.has(k)) {
          diagnostics.push({
            id: `diag-manifest-unknown-setting-${k}`,
            code: DiagnosticCodes.PROJ_INVALID_CONFIG,
            severity: "warning",
            impact: "advisory",
            recovery: "continue",
            origin: "nova-project-model",
            title: "Unknown setting field",
            message: `Unrecognized field '${k}' in manifest settings.`,
            fingerprint: `fp:${DiagnosticCodes.PROJ_INVALID_CONFIG}:${manifestUri}:settings:unknown:${k}`,
            projectRevision,
            primary: { uri: manifestUri, start: 0, end: 0 },
          });
        }
      }
    }
  }

  // 5b. Stores validation (optional)
  if (obj.stores !== undefined) {
    if (typeof obj.stores !== "object" || obj.stores === null || Array.isArray(obj.stores)) {
      diagnostics.push({
        id: "diag-manifest-stores",
        code: DiagnosticCodes.PROJ_INVALID_CONFIG,
        severity: "error",
        impact: "blocking",
        recovery: "needs-user-action",
        origin: "nova-project-model",
        title: "Invalid stores",
        message: "Manifest 'stores' must be an object mapping a name to a store declaration.",
        fingerprint: `fp:${DiagnosticCodes.PROJ_INVALID_CONFIG}:${manifestUri}:stores`,
        projectRevision,
        primary: { uri: manifestUri, start: 0, end: 0 },
      });
    } else {
      for (const [name, store] of Object.entries(obj.stores as Record<string, any>)) {
        // The name is a variable in the templates, so it has to be a plain
        // identifier: anything else could not be read as {name}.
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || ["__proto__", "constructor", "prototype"].includes(name)) {
          diagnostics.push({
            id: `diag-manifest-store-${name}`,
            code: DiagnosticCodes.PROJ_INVALID_CONFIG,
            severity: "error",
            impact: "blocking",
            recovery: "needs-user-action",
            origin: "nova-project-model",
            title: "Invalid store name",
            message: `The store '${name}' must be a plain identifier, so a template can read it as {${name}}.`,
            fingerprint: `fp:${DiagnosticCodes.PROJ_INVALID_CONFIG}:${manifestUri}:stores:${name}`,
            projectRevision,
            primary: { uri: manifestUri, start: 0, end: 0 },
          });
          continue;
        }
        if (!store || typeof store !== "object" || Array.isArray(store)) {
          diagnostics.push({
            id: `diag-manifest-store-${name}`,
            code: DiagnosticCodes.PROJ_INVALID_CONFIG,
            severity: "error",
            impact: "blocking",
            recovery: "needs-user-action",
            origin: "nova-project-model",
            title: "Invalid store",
            message: `The store '${name}' must be an object with a 'value' and/or a 'load'.`,
            fingerprint: `fp:${DiagnosticCodes.PROJ_INVALID_CONFIG}:${manifestUri}:stores:${name}`,
            projectRevision,
            primary: { uri: manifestUri, start: 0, end: 0 },
          });
          continue;
        }
        if (store.load !== undefined && (typeof store.load !== "string" || store.load.trim() === "")) {
          diagnostics.push({
            id: `diag-manifest-store-${name}`,
            code: DiagnosticCodes.PROJ_INVALID_CONFIG,
            severity: "error",
            impact: "blocking",
            recovery: "needs-user-action",
            origin: "nova-project-model",
            title: "Invalid store source",
            message: `The store '${name}' must load from a URL.`,
            fingerprint: `fp:${DiagnosticCodes.PROJ_INVALID_CONFIG}:${manifestUri}:stores:${name}`,
            projectRevision,
            primary: { uri: manifestUri, start: 0, end: 0 },
          });
        }
        if (
          store.value !== undefined &&
          typeof store.value !== "string" &&
          typeof store.value !== "number" &&
          typeof store.value !== "boolean"
        ) {
          diagnostics.push({
            id: `diag-manifest-store-${name}`,
            code: DiagnosticCodes.PROJ_INVALID_CONFIG,
            severity: "error",
            impact: "blocking",
            recovery: "needs-user-action",
            origin: "nova-project-model",
            title: "Invalid store value",
            message: `The store '${name}' must hold a string, a number or a boolean.`,
            fingerprint: `fp:${DiagnosticCodes.PROJ_INVALID_CONFIG}:${manifestUri}:stores:${name}:value`,
            projectRevision,
            primary: { uri: manifestUri, start: 0, end: 0 },
          });
        }
      }
    }
  }

  // 6. Routes validation (optional)
  if (obj.routes !== undefined) {
    if (typeof obj.routes !== "object" || obj.routes === null || Array.isArray(obj.routes)) {
      diagnostics.push({
        id: `diag-manifest-routes`,
        code: DiagnosticCodes.PROJ_INVALID_CONFIG,
        severity: "error",
        impact: "blocking",
        recovery: "needs-user-action",
        origin: "nova-project-model",
        title: "Invalid routes mapping",
        message: "Manifest 'routes' must be an object mapping URL paths to .nv files.",
        fingerprint: `fp:${DiagnosticCodes.PROJ_INVALID_CONFIG}:${manifestUri}:routes`,
        projectRevision,
        primary: { uri: manifestUri, start: 0, end: 0 },
      });
    } else {
      const routesObj = obj.routes as Record<string, unknown>;
      for (const [rPath, rFile] of Object.entries(routesObj)) {
        if (!rPath.startsWith("/")) {
          diagnostics.push({
            id: `diag-manifest-route-path-${rPath}`,
            code: DiagnosticCodes.PROJ_INVALID_CONFIG,
            severity: "error",
            impact: "blocking",
            recovery: "needs-user-action",
            origin: "nova-project-model",
            title: "Invalid route path",
            message: `Route path '${rPath}' must start with '/'.`,
            fingerprint: `fp:${DiagnosticCodes.PROJ_INVALID_CONFIG}:${manifestUri}:route:${rPath}`,
            projectRevision,
            primary: { uri: manifestUri, start: 0, end: 0 },
          });
        }
        if (typeof rFile !== "string" || !rFile.trim().endsWith(".nv")) {
          diagnostics.push({
            id: `diag-manifest-route-file-${rPath}`,
            code: DiagnosticCodes.PROJ_INVALID_CONFIG,
            severity: "error",
            impact: "blocking",
            recovery: "needs-user-action",
            origin: "nova-project-model",
            title: "Invalid route component file",
            message: `Route '${rPath}' target file must be a relative path ending in '.nv'.`,
            fingerprint: `fp:${DiagnosticCodes.PROJ_INVALID_CONFIG}:${manifestUri}:route-file:${rPath}`,
            projectRevision,
            primary: { uri: manifestUri, start: 0, end: 0 },
          });
        } else if (rFile.includes("..") || rFile.startsWith("/") || rFile.startsWith("\\") || /^[a-zA-Z]:/.test(rFile)) {
          diagnostics.push({
            id: `diag-manifest-route-traversal-${rPath}`,
            code: DiagnosticCodes.PROJ_INVALID_CONFIG,
            severity: "error",
            impact: "blocking",
            recovery: "needs-user-action",
            origin: "nova-project-model",
            title: "Invalid route component path",
            message: `Route '${rPath}' target file may not contain '..' or be an absolute path.`,
            fingerprint: `fp:${DiagnosticCodes.PROJ_INVALID_CONFIG}:${manifestUri}:route-traversal:${rPath}`,
            projectRevision,
            primary: { uri: manifestUri, start: 0, end: 0 },
          });
        }
      }
    }
  }

  // 6.5 The packages the project depends on (installed with `nova add`).
  if (obj.packages !== undefined) {
    if (typeof obj.packages !== "object" || obj.packages === null || Array.isArray(obj.packages)) {
      diagnostics.push({
        id: `diag-manifest-packages`,
        code: DiagnosticCodes.PROJ_INVALID_CONFIG,
        severity: "error",
        impact: "blocking",
        recovery: "needs-user-action",
        origin: "nova-project-model",
        title: "Invalid packages block",
        message: `Manifest 'packages' must be an object.`,
        fingerprint: `fp:${DiagnosticCodes.PROJ_INVALID_CONFIG}:${manifestUri}:packages`,
        projectRevision,
        primary: { uri: manifestUri, start: 0, end: 0 },
      });
    } else {
      for (const [name, spec] of Object.entries(obj.packages as Record<string, unknown>)) {
        if (typeof spec !== "string" || spec.trim().length === 0) {
          diagnostics.push({
            id: `diag-manifest-package-${name}`,
            code: DiagnosticCodes.PROJ_INVALID_CONFIG,
            severity: "error",
            impact: "blocking",
            recovery: "needs-user-action",
            origin: "nova-project-model",
            title: "Invalid package version",
            message: `The version of package '${name}' must be a non-empty string.`,
            fingerprint: `fp:${DiagnosticCodes.PROJ_INVALID_CONFIG}:${manifestUri}:package:${name}`,
            projectRevision,
            primary: { uri: manifestUri, start: 0, end: 0 },
          });
        }
      }
    }
  }

  // 6.6 The API contract (the file that says what each endpoint returns).
  if (obj.contract !== undefined) {
    if (typeof obj.contract !== "string" || obj.contract.trim().length === 0) {
      diagnostics.push({
        id: "diag-manifest-contract",
        code: DiagnosticCodes.PROJ_INVALID_CONFIG,
        severity: "error",
        impact: "blocking",
        recovery: "needs-user-action",
        origin: "nova-project-model",
        title: "Invalid contract path",
        message: `Manifest 'contract' must be a path to the contract file (e.g. 'nova.contract.json').`,
        fingerprint: `fp:${DiagnosticCodes.PROJ_INVALID_CONFIG}:${manifestUri}:contract`,
        projectRevision,
        primary: { uri: manifestUri, start: 0, end: 0 },
      });
    } else if (obj.contract.includes("..") || obj.contract.startsWith("/") || /^[A-Za-z]:/.test(obj.contract)) {
      diagnostics.push({
        id: "diag-manifest-contract-escape",
        code: DiagnosticCodes.PROJ_INVALID_CONFIG,
        severity: "error",
        impact: "blocking",
        recovery: "needs-user-action",
        origin: "nova-project-model",
        title: "Invalid contract path",
        message: `The contract path '${obj.contract}' must stay inside the project.`,
        fingerprint: `fp:${DiagnosticCodes.PROJ_INVALID_CONFIG}:${manifestUri}:contract:escape`,
        projectRevision,
        primary: { uri: manifestUri, start: 0, end: 0 },
      });
    }
  }

  // 6.7 The real-time streams (SSE endpoints whose events invalidate queries).
  if (obj.realtime !== undefined) {
    const realtime = obj.realtime as Record<string, unknown>;
    if (typeof realtime !== "object" || realtime === null || Array.isArray(realtime)) {
      diagnostics.push({
        id: "diag-manifest-realtime",
        code: DiagnosticCodes.PROJ_INVALID_CONFIG,
        severity: "error",
        impact: "blocking",
        recovery: "needs-user-action",
        origin: "nova-project-model",
        title: "Invalid realtime block",
        message: `Manifest 'realtime' must be an object with a 'streams' list.`,
        fingerprint: `fp:${DiagnosticCodes.PROJ_INVALID_CONFIG}:${manifestUri}:realtime`,
        projectRevision,
        primary: { uri: manifestUri, start: 0, end: 0 },
      });
    } else if (realtime.streams !== undefined) {
      if (!Array.isArray(realtime.streams)) {
        diagnostics.push({
          id: "diag-manifest-realtime-streams",
          code: DiagnosticCodes.PROJ_INVALID_CONFIG,
          severity: "error",
          impact: "blocking",
          recovery: "needs-user-action",
          origin: "nova-project-model",
          title: "Invalid realtime streams",
          message: `Manifest 'realtime.streams' must be a list of streams.`,
          fingerprint: `fp:${DiagnosticCodes.PROJ_INVALID_CONFIG}:${manifestUri}:realtime:streams`,
          projectRevision,
          primary: { uri: manifestUri, start: 0, end: 0 },
        });
      } else {
        for (const [index, stream] of realtime.streams.entries()) {
          const spec = stream as Record<string, unknown>;
          const url = typeof spec?.url === "string" ? spec.url : "";
          if (url === "") {
            diagnostics.push({
              id: `diag-manifest-realtime-stream-${index}`,
              code: DiagnosticCodes.PROJ_INVALID_CONFIG,
              severity: "error",
              impact: "blocking",
              recovery: "needs-user-action",
              origin: "nova-project-model",
              title: "Invalid realtime stream",
              message: `Every stream needs a 'url'.`,
              fingerprint: `fp:${DiagnosticCodes.PROJ_INVALID_CONFIG}:${manifestUri}:realtime:stream:${index}`,
              projectRevision,
              primary: { uri: manifestUri, start: 0, end: 0 },
            });
            continue;
          }
          if (spec.invalidates !== undefined && !Array.isArray(spec.invalidates)) {
            diagnostics.push({
              id: `diag-manifest-realtime-stream-invalidates-${index}`,
              code: DiagnosticCodes.PROJ_INVALID_CONFIG,
              severity: "error",
              impact: "blocking",
              recovery: "needs-user-action",
              origin: "nova-project-model",
              title: "Invalid realtime stream",
              message: `The 'invalidates' of a stream must be a list of query URLs.`,
              fingerprint: `fp:${DiagnosticCodes.PROJ_INVALID_CONFIG}:${manifestUri}:realtime:stream:invalidates:${index}`,
              projectRevision,
              primary: { uri: manifestUri, start: 0, end: 0 },
            });
          }
        }
      }
    }
  }

  // 7. Warn on unknown top-level manifest fields
  const knownRootKeys = new Set([
    "name",
    "version",
    "schemaVersion",
    "entry",
    "settings",
    "routes",
    "routeLayouts",
    "motion",
    "packages",
    "stores",
    "contract",
    "realtime",
  ]);
  for (const k of Object.keys(obj)) {
    if (!knownRootKeys.has(k)) {
      diagnostics.push({
        id: `diag-manifest-unknown-root-${k}`,
        code: DiagnosticCodes.PROJ_INVALID_CONFIG,
        severity: "warning",
        impact: "advisory",
        recovery: "continue",
        origin: "nova-project-model",
        title: "Unknown manifest field",
        message: `Unrecognized top-level field '${k}' in 'nova.project.json'.`,
        fingerprint: `fp:${DiagnosticCodes.PROJ_INVALID_CONFIG}:${manifestUri}:unknown:${k}`,
        projectRevision,
        primary: { uri: manifestUri, start: 0, end: 0 },
      });
    }
  }

  const hasErrors = diagnostics.some((d) => d.severity === "error");
  return {
    valid: !hasErrors,
    manifest: hasErrors ? undefined : (obj as unknown as NovaProjectManifest),
    diagnostics,
  };
}

export interface ElementNode {
  id: string; // Stable UUID or deterministic component identifier
  tag: string;
  attributes: Record<string, string | number | boolean>;
  styles: Record<string, string | number>;
  children: Array<ElementNode | string>;
  parentId?: string;
}

export interface DocumentModel {
  uri: string;
  version: number;
  root: ElementNode;
}

/**
 * Structural deep clone of an ElementNode subtree.
 * Iterative (no recursion depth limit) and ~30x faster than JSON round-trip
 * since it avoids serialize/parse string churn. ElementNode fields are all
 * primitives or shallow records of primitives, so member-wise copies suffice.
 * `parentId` is intentionally NOT copied; `reindex()` re-derives it.
 */
function cloneElementNode(node: ElementNode): ElementNode {
  const root: ElementNode = {
    id: node.id,
    tag: node.tag,
    attributes: node.attributes ? { ...node.attributes } : {},
    styles: node.styles ? { ...node.styles } : {},
    children: [],
  };
  if (node.parentId !== undefined) root.parentId = node.parentId;
  const stack: Array<{ src: ElementNode; dst: ElementNode }> = [{ src: node, dst: root }];
  while (stack.length > 0) {
    const { src, dst } = stack.pop()!;
    const children = src.children;
    if (!Array.isArray(children)) continue;
    const out = dst.children;
    for (let i = 0; i < children.length; i++) {
      const child = children[i];
      if (typeof child === "string" || child === null || typeof child !== "object") {
        out.push(child as ElementNode | string);
      } else {
        const clone: ElementNode = {
          id: child.id,
          tag: child.tag,
          attributes: child.attributes ? { ...child.attributes } : {},
          styles: child.styles ? { ...child.styles } : {},
          children: [],
        };
        if (child.parentId !== undefined) clone.parentId = child.parentId;
        out.push(clone);
        stack.push({ src: child, dst: clone });
      }
    }
  }
  return root;
}

export type OperationType =
  | "set-property"
  | "set-style"
  | "insert-node"
  | "remove-node"
  | "move-node";

export interface BaseOperation {
  id: string;
  type: OperationType;
  targetId: string;
  timestamp: number;
}

export interface SetPropertyOperation extends BaseOperation {
  type: "set-property";
  key: string;
  value: string | number | boolean;
  previousValue?: string | number | boolean;
}

export interface SetStyleOperation extends BaseOperation {
  type: "set-style";
  property: string;
  value: string | number;
  previousValue?: string | number;
}

export interface InsertNodeOperation extends BaseOperation {
  type: "insert-node";
  node: ElementNode;
  index: number;
}

export interface RemoveNodeOperation extends BaseOperation {
  type: "remove-node";
  removedNode?: ElementNode;
  previousIndex?: number;
}

export interface MoveNodeOperation extends BaseOperation {
  type: "move-node";
  newParentId: string;
  newIndex: number;
  previousParentId?: string;
  previousIndex?: number;
}

export type DocumentOperation =
  | SetPropertyOperation
  | SetStyleOperation
  | InsertNodeOperation
  | RemoveNodeOperation
  | MoveNodeOperation;

export interface TransactionResult {
  success: boolean;
  revision: number;
  error?: string;
  diagnosticCode?: string;
}

export class ProjectDocument {
  private document: DocumentModel;
  private readonly nodeIndex = new Map<string, ElementNode>();
  private readonly undoStack: DocumentOperation[] = [];
  private readonly redoStack: DocumentOperation[] = [];
  private readonly maxHistory: number;

  constructor(document: DocumentModel, maxHistory: number = 50) {
    this.maxHistory = typeof maxHistory === "number" && maxHistory > 0 ? maxHistory : 50;

    if (!document.root || typeof document.root !== "object") {
      throw new Error("ProjectDocument requires a non-null 'root' element node.");
    }

    // Validate initial tree for duplicate IDs and cycles BEFORE serialization.
    // Iterative DFS so a pathologically deep incoming tree cannot overflow the
    // call stack (it is rejected with a clear error instead).
    const seen = new Set<string>();
    const onPath = new Set<ElementNode>();
    const root = document.root;
    if (seen.has(root.id)) {
      throw new Error(`Duplicate node ID '${root.id}' in initial document tree`);
    }
    seen.add(root.id);
    onPath.add(root);
    const stack: Array<{ node: ElementNode; index: number }> = [{ node: root, index: 0 }];
    while (stack.length > 0) {
      const frame = stack[stack.length - 1];
      const children = Array.isArray(frame.node.children) ? frame.node.children : [];
      if (frame.index >= children.length) {
        onPath.delete(frame.node);
        stack.pop();
        continue;
      }
      const child = children[frame.index];
      frame.index++;
      if (typeof child !== "string" && child) {
        if (onPath.has(child)) {
          throw new Error(`Cycle detected in initial document tree at node '${child.id}'`);
        }
        if (seen.has(child.id)) {
          throw new Error(`Duplicate node ID '${child.id}' in initial document tree`);
        }
        seen.add(child.id);
        onPath.add(child);
        stack.push({ node: child, index: 0 });
      }
    }

    this.document = {
      uri: document.uri,
      version: document.version,
      root: cloneElementNode(document.root),
    };
    if (!Array.isArray(this.document.root.children)) {
      this.document.root.children = [];
    }
    if (!this.document.root.attributes) {
      this.document.root.attributes = {};
    }
    if (!this.document.root.styles) {
      this.document.root.styles = {};
    }

    this.reindex(this.document.root);
  }

  public get model(): Readonly<DocumentModel> {
    return {
      uri: this.document.uri,
      version: this.document.version,
      root: cloneElementNode(this.document.root),
    };
  }

  public get version(): number {
    return this.document.version;
  }

  public get root(): ElementNode {
    // Defensive deep clone: prevents callers from mutating or relinking the live internal tree,
    // which would desynchronize nodeIndex and bypass cycle/duplicate validation.
    return cloneElementNode(this.document.root);
  }

  public get historyLimit(): number {
    return this.maxHistory;
  }

  public toJSON(): ElementNode {
    return cloneElementNode(this.document.root);
  }

  public get canUndo(): boolean {
    return this.undoStack.length > 0;
  }

  public get canRedo(): boolean {
    return this.redoStack.length > 0;
  }

  public getNode(id: string): ElementNode | undefined {
    const node = this.nodeIndex.get(id);
    return node ? cloneElementNode(node) : undefined;
  }

  private indexSubtree(node: ElementNode, parentId?: string): void {
    this.reindex(node, parentId);
  }

  private reindex(node: ElementNode, parentId?: string): void {
    if (!node) return;
    // Iterative pre-order traversal: avoids stack overflow on deeply nested trees.
    const stack: Array<{ node: ElementNode; parentId?: string }> = [{ node, parentId }];
    while (stack.length > 0) {
      const { node: current, parentId: pid } = stack.pop()!;
      if (!current) continue;
      current.parentId = pid;
      if (!Array.isArray(current.children)) {
        current.children = [];
      }
      if (!current.attributes) {
        current.attributes = {};
      }
      if (!current.styles) {
        current.styles = {};
      }
      this.nodeIndex.set(current.id, current);
      const children = current.children;
      for (let i = children.length - 1; i >= 0; i--) {
        const child = children[i];
        if (typeof child !== "string" && child) {
          stack.push({ node: child, parentId: current.id });
        }
      }
    }
  }

  private unindex(node: ElementNode): void {
    if (!node) return;
    const stack: ElementNode[] = [node];
    const seen = new Set<ElementNode>();
    while (stack.length > 0) {
      const current = stack.pop()!;
      if (!current || seen.has(current)) continue;
      seen.add(current);
      this.nodeIndex.delete(current.id);
      const children = Array.isArray(current.children) ? current.children : [];
      for (const child of children) {
        if (typeof child !== "string" && child) {
          stack.push(child);
        }
      }
    }
  }

  private collectSubtreeIds(
    node: ElementNode,
    ids: string[] = [],
    visitedNodes: Set<ElementNode> = new Set()
  ): string[] {
    if (!node) return ids;
    // Iterative pre-order traversal with an explicit path set for cycle detection.
    const stack: Array<{ node: ElementNode; exit: boolean }> = [{ node, exit: false }];
    const onPath = new Set<ElementNode>();
    while (stack.length > 0) {
      const frame = stack.pop()!;
      const current = frame.node;
      if (!current) continue;
      if (frame.exit) {
        onPath.delete(current);
        visitedNodes.delete(current);
        continue;
      }
      if (onPath.has(current)) {
        throw new Error(`Cycle detected in element subtree at node '${current.id}'`);
      }
      onPath.add(current);
      visitedNodes.add(current);
      ids.push(current.id);
      stack.push({ node: current, exit: true });
      const children = Array.isArray(current.children) ? current.children : [];
      for (let i = children.length - 1; i >= 0; i--) {
        const child = children[i];
        if (typeof child !== "string" && child) {
          stack.push({ node: child, exit: false });
        }
      }
    }
    return ids;
  }

  /**
   * Apply an atomic operation with inverse recorded for undo/redo.
   */
  public applyOperation(op: DocumentOperation): TransactionResult {
    const target = this.nodeIndex.get(op.targetId);
    if (!target && op.type !== "insert-node") {
      return {
        success: false,
        revision: this.document.version,
        error: `Target node with ID '${op.targetId}' not found.`,
        diagnosticCode: DiagnosticCodes.PROJ_DUPLICATE_IDENTITY,
      };
    }

    switch (op.type) {
      case "set-property": {
        op.previousValue = target!.attributes[op.key];
        target!.attributes[op.key] = op.value;
        break;
      }
      case "set-style": {
        op.previousValue = target!.styles[op.property];
        target!.styles[op.property] = op.value;
        break;
      }
      case "insert-node": {
        // Reject malformed nodes up front. Without this, JSON.clone of undefined throws
        // SyntaxError and a null node would be spliced into children, crashing later consumers.
        if (op.node === null || op.node === undefined || typeof op.node !== "object") {
          return {
            success: false,
            revision: this.document.version,
            error: "insert-node requires a non-null 'node' object.",
            diagnosticCode: DiagnosticCodes.LANG_INVALID_NESTING,
          };
        }
        if (typeof (op.node as ElementNode).id !== "string" || (op.node as ElementNode).id.length === 0) {
          return {
            success: false,
            revision: this.document.version,
            error: "insert-node requires 'node.id' to be a non-empty string.",
            diagnosticCode: DiagnosticCodes.PROJ_DUPLICATE_IDENTITY,
          };
        }

        // Validate duplicate node IDs within the incoming subtree itself and catch cycles
        let subtreeIds: string[];
        try {
          subtreeIds = this.collectSubtreeIds(op.node);
        } catch (err) {
          return {
            success: false,
            revision: this.document.version,
            error: err instanceof Error ? err.message : String(err),
            diagnosticCode: DiagnosticCodes.LANG_INVALID_NESTING,
          };
        }

        const uniqueSubtreeIds = new Set(subtreeIds);
        if (uniqueSubtreeIds.size !== subtreeIds.length) {
          return {
            success: false,
            revision: this.document.version,
            error: "Duplicate node ID found within the incoming subtree itself.",
            diagnosticCode: DiagnosticCodes.PROJ_DUPLICATE_IDENTITY,
          };
        }

        // Validate duplicate node ID against existing document
        const duplicateId = subtreeIds.find(id => this.nodeIndex.has(id));
        if (duplicateId) {
          return {
            success: false,
            revision: this.document.version,
            error: `Duplicate node ID '${duplicateId}' already exists in document.`,
            diagnosticCode: DiagnosticCodes.PROJ_DUPLICATE_IDENTITY,
          };
        }

        const parent = this.nodeIndex.get(op.targetId);
        if (!parent) {
          return {
            success: false,
            revision: this.document.version,
            error: `Parent node '${op.targetId}' does not exist for insertion.`,
            diagnosticCode: DiagnosticCodes.LANG_INVALID_NESTING,
          };
        }

        if (!Array.isArray(parent.children)) {
          parent.children = [];
        }

        // Validate insertion index
        if (typeof op.index !== "number" || op.index < 0 || op.index > parent.children.length) {
          return {
            success: false,
            revision: this.document.version,
            error: `Invalid insertion index ${op.index}. Parent has ${parent.children.length} children.`,
            diagnosticCode: DiagnosticCodes.LANG_INVALID_NESTING,
          };
        }
        
        // Deep clone the node being inserted to ensure ownership, and store it on the operation
        const nodeToInsert = cloneElementNode(op.node);
        if (!Array.isArray(nodeToInsert.children)) {
          nodeToInsert.children = [];
        }
        op.node = nodeToInsert;
        parent.children.splice(op.index, 0, nodeToInsert);
        this.reindex(nodeToInsert, parent.id);
        break;
      }
      case "remove-node": {
        const parent = target!.parentId ? this.nodeIndex.get(target!.parentId) : undefined;
        if (!parent) {
          return {
            success: false,
            revision: this.document.version,
            error: "Cannot remove root node without a parent.",
            diagnosticCode: DiagnosticCodes.LANG_INVALID_NESTING,
          };
        }
        if (!Array.isArray(parent.children)) {
          parent.children = [];
        }
        const idx = parent.children.indexOf(target!);
        if (idx === -1) {
          // Previously this fell through to a success result with no mutation, poisoning the
          // undo stack with an unusable entry.
          return {
            success: false,
            revision: this.document.version,
            error: `Node '${target!.id}' was not found in its parent's children.`,
            diagnosticCode: DiagnosticCodes.LANG_INVALID_NESTING,
          };
        }
        op.previousIndex = idx;
        op.removedNode = target;
        parent.children.splice(idx, 1);
        this.unindex(target!);
        break;
      }
      case "move-node": {
        const newParent = this.nodeIndex.get(op.newParentId);
        if (!newParent) {
          return {
            success: false,
            revision: this.document.version,
            error: `Target parent '${op.newParentId}' not found.`,
            diagnosticCode: DiagnosticCodes.LANG_INVALID_NESTING,
          };
        }

        // Prevent cycle: Cannot move a node into itself or any of its descendants
        if (this.isDescendantOf(newParent, target!)) {
          return {
            success: false,
            revision: this.document.version,
            error: `Cannot move node '${target!.id}' into itself or its descendant.`,
            diagnosticCode: DiagnosticCodes.LANG_INVALID_NESTING,
          };
        }

        const oldParent = target!.parentId ? this.nodeIndex.get(target!.parentId) : undefined;
        if (!oldParent) {
          return {
            success: false,
            revision: this.document.version,
            error: "Cannot move root node.",
            diagnosticCode: DiagnosticCodes.LANG_INVALID_NESTING,
          };
        }

        if (!Array.isArray(oldParent.children)) {
          oldParent.children = [];
        }
        if (!Array.isArray(newParent.children)) {
          newParent.children = [];
        }

        const oldIdx = oldParent.children.indexOf(target!);
        if (oldIdx === -1) {
          return {
            success: false,
            revision: this.document.version,
            error: "Node not found in current parent.",
            diagnosticCode: DiagnosticCodes.LANG_INVALID_NESTING,
          };
        }

        // Validate destination index
        // Target is in oldParent. If newParent === oldParent, max index is children.length - 1 (or children.length if counting before removal)
        const effectiveLength = (newParent === oldParent) ? newParent.children.length - 1 : newParent.children.length;
        if (typeof op.newIndex !== "number" || op.newIndex < 0 || op.newIndex > effectiveLength) {
          return {
            success: false,
            revision: this.document.version,
            error: `Invalid move destination index ${op.newIndex}.`,
            diagnosticCode: DiagnosticCodes.LANG_INVALID_NESTING,
          };
        }

        op.previousParentId = oldParent.id;
        op.previousIndex = oldIdx;

        // Perform move atomically
        oldParent.children.splice(oldIdx, 1);
        newParent.children.splice(op.newIndex, 0, target!);
        target!.parentId = newParent.id;
        break;
      }
    }

    this.document.version++;
    this.undoStack.push(op);
    if (this.undoStack.length > this.maxHistory) {
      this.undoStack.shift();
    }
    this.redoStack.length = 0; // Clear redo upon new operation

    return {
      success: true,
      revision: this.document.version,
    };
  }

  private isDescendantOf(potentialDescendant: ElementNode, ancestor: ElementNode): boolean {
    if (potentialDescendant.id === ancestor.id) return true;
    const seen = new Set<string>([potentialDescendant.id]);
    let curr = potentialDescendant.parentId ? this.nodeIndex.get(potentialDescendant.parentId) : undefined;
    while (curr) {
      if (curr.id === ancestor.id) return true;
      if (seen.has(curr.id)) return false; // corrupted parent chain: stop instead of looping forever
      seen.add(curr.id);
      curr = curr.parentId ? this.nodeIndex.get(curr.parentId) : undefined;
    }
    return false;
  }

  public undo(): boolean {
    if (this.undoStack.length === 0) return false;
    const op = this.undoStack[this.undoStack.length - 1];

    const target = this.nodeIndex.get(op.targetId);
    if (!target && op.type !== "remove-node") return false;

    // Validate prerequisites before modifying state
    switch (op.type) {
      case "insert-node": {
        const parent = this.nodeIndex.get(op.targetId);
        if (!parent || !(parent.children || []).includes(op.node)) return false;
        break;
      }
      case "remove-node": {
        if (!op.removedNode || op.previousIndex === undefined) return false;
        const parentId = op.removedNode.parentId;
        if (!parentId || !this.nodeIndex.has(parentId)) return false;
        break;
      }
      case "move-node": {
        if (op.previousParentId === undefined || op.previousIndex === undefined) return false;
        const currentParent = this.nodeIndex.get(op.newParentId);
        const originalParent = this.nodeIndex.get(op.previousParentId);
        if (!currentParent || !originalParent || !(currentParent.children || []).includes(target!)) return false;
        break;
      }
    }

    // Pop now that operation is guaranteed executable
    this.undoStack.pop();

    switch (op.type) {
      case "set-property": {
        if (op.previousValue !== undefined) {
          target!.attributes[op.key] = op.previousValue;
        } else {
          delete target!.attributes[op.key];
        }
        break;
      }
      case "set-style": {
        if (op.previousValue !== undefined) {
          target!.styles[op.property] = op.previousValue;
        } else {
          delete target!.styles[op.property];
        }
        break;
      }
      case "insert-node": {
        const parent = this.nodeIndex.get(op.targetId)!;
        if (!Array.isArray(parent.children)) parent.children = [];
        const idx = parent.children.indexOf(op.node);
        if (idx !== -1) {
          parent.children.splice(idx, 1);
          this.unindex(op.node);
        }
        break;
      }
      case "remove-node": {
        const parent = this.nodeIndex.get(op.removedNode!.parentId!)!;
        if (!Array.isArray(parent.children)) parent.children = [];
        parent.children.splice(op.previousIndex!, 0, op.removedNode!);
        this.reindex(op.removedNode!, parent.id);
        break;
      }
      case "move-node": {
        const currentParent = this.nodeIndex.get(op.newParentId)!;
        const originalParent = this.nodeIndex.get(op.previousParentId!)!;
        if (!Array.isArray(currentParent.children)) currentParent.children = [];
        if (!Array.isArray(originalParent.children)) originalParent.children = [];
        const idx = currentParent.children.indexOf(target!);
        if (idx !== -1) {
          currentParent.children.splice(idx, 1);
          originalParent.children.splice(op.previousIndex!, 0, target!);
          target!.parentId = originalParent.id;
        }
        break;
      }
    }

    this.document.version++;
    this.redoStack.push(op);
    if (this.redoStack.length > this.maxHistory) {
      this.redoStack.shift();
    }
    return true;
  }

  public redo(): boolean {
    if (this.redoStack.length === 0) return false;
    const op = this.redoStack[this.redoStack.length - 1];

    const target = this.nodeIndex.get(op.targetId);
    if (!target && op.type !== "insert-node") return false;

    // Validate prerequisites before modifying state
    switch (op.type) {
      case "insert-node": {
        const parent = this.nodeIndex.get(op.targetId);
        if (!parent) return false;
        if (!op.node) {
          this.redoStack.pop();
          return false;
        }
        // Guard against duplicate IDs created between undo and redo.
        let subtreeIds: string[];
        try {
          subtreeIds = this.collectSubtreeIds(op.node);
        } catch {
          this.redoStack.pop();
          return false;
        }
        if (subtreeIds.some((id) => this.nodeIndex.has(id))) {
          this.redoStack.pop();
          return false;
        }
        break;
      }
      case "remove-node": {
        if (!op.removedNode || op.previousIndex === undefined) return false;
        const parent = op.removedNode.parentId ? this.nodeIndex.get(op.removedNode.parentId) : undefined;
        if (!parent || !(parent.children || []).includes(op.removedNode)) return false;
        break;
      }
      case "move-node": {
        const currentParent = target!.parentId ? this.nodeIndex.get(target!.parentId) : undefined;
        const targetParent = this.nodeIndex.get(op.newParentId);
        if (!currentParent || !targetParent || !(currentParent.children || []).includes(target!)) return false;
        break;
      }
    }

    // Pop now that operation is guaranteed executable
    this.redoStack.pop();

    switch (op.type) {
      case "set-property": {
        target!.attributes[op.key] = op.value;
        break;
      }
      case "set-style": {
        target!.styles[op.property] = op.value;
        break;
      }
      case "insert-node": {
        const parent = this.nodeIndex.get(op.targetId)!;
        if (!Array.isArray(parent.children)) parent.children = [];
        parent.children.splice(op.index, 0, op.node);
        this.reindex(op.node, parent.id);
        break;
      }
      case "remove-node": {
        const parent = this.nodeIndex.get(op.removedNode!.parentId!)!;
        if (!Array.isArray(parent.children)) parent.children = [];
        const idx = parent.children.indexOf(op.removedNode!);
        if (idx !== -1) {
          parent.children.splice(idx, 1);
        } else if (op.previousIndex !== undefined) {
          parent.children.splice(op.previousIndex, 1);
        }
        this.unindex(op.removedNode!);
        break;
      }
      case "move-node": {
        const currentParent = this.nodeIndex.get(target!.parentId!)!;
        const targetParent = this.nodeIndex.get(op.newParentId)!;
        if (!Array.isArray(currentParent.children)) currentParent.children = [];
        if (!Array.isArray(targetParent.children)) targetParent.children = [];
        const idx = currentParent.children.indexOf(target!);
        if (idx !== -1) {
          currentParent.children.splice(idx, 1);
          targetParent.children.splice(op.newIndex, 0, target!);
          target!.parentId = targetParent.id;
        }
        break;
      }
    }

    this.document.version++;
    this.undoStack.push(op);
    if (this.undoStack.length > this.maxHistory) {
      this.undoStack.shift();
    }
    return true;
  }
}

export interface ComponentSymbol {
  name: string;
  uri: string;
  root: ElementNode;
  dependencies: string[];
}

export interface ProjectGraphValidation {
  valid: boolean;
  diagnostics: Diagnostic[];
}

export function extractComponentDependencies(
  node: ElementNode,
  cancellationToken?: CancellationToken
): string[] {
  const deps = new Set<string>();
  const visited = new Set<ElementNode>();

  // Iterative traversal: avoids stack overflow on deeply nested component trees.
  if (node) {
    const stack: ElementNode[] = [node];
    while (stack.length > 0) {
      cancellationToken?.throwIfCancelled();
      const curr = stack.pop()!;
      if (!curr || typeof curr !== "object" || visited.has(curr)) {
        continue;
      }
      visited.add(curr);

      if (typeof curr.tag === "string" && /^[A-Z][a-zA-Z0-9_]*$/.test(curr.tag)) {
        deps.add(curr.tag);
      }
      const children = Array.isArray(curr.children) ? curr.children : [];
      for (let i = children.length - 1; i >= 0; i--) {
        const child = children[i];
        if (typeof child !== "string" && child) {
          stack.push(child);
        }
      }
    }
  }
  return Array.from(deps);
}

export class ProjectGraph {
  private symbols = new Map<string, ComponentSymbol>();
  private uriToComponents = new Map<string, Set<string>>();
  private documentCache = new Map<string, ProjectDocument>();

  public registerComponent(
    uri: string,
    name: string,
    root: ElementNode,
    projectRevision = 1,
    cancellationToken?: CancellationToken
  ): { success: boolean; diagnostics: Diagnostic[] } {
    cancellationToken?.throwIfCancelled();
    const diagnostics: Diagnostic[] = [];

    const existing = this.symbols.get(name);
    if (existing && existing.uri !== uri) {
      diagnostics.push({
        id: `diag-dup-comp-${name}`,
        code: DiagnosticCodes.PROJ_DUPLICATE_IDENTITY,
        severity: "error",
        impact: "blocking",
        recovery: "needs-user-action",
        origin: "nova-project-model",
        title: "Duplicate component declaration",
        message: `Component '${name}' declared in '${uri}' conflicts with existing declaration in '${existing.uri}'.`,
        fingerprint: `fp:${DiagnosticCodes.PROJ_DUPLICATE_IDENTITY}:${uri}:dup-comp:${name}`,
        projectRevision,
        primary: { uri, start: 0, end: 0 },
      });
      return { success: false, diagnostics };
    }

    // Prune previous component symbols defined in this file that are no longer present (renamed)
    const prevComps = this.uriToComponents.get(uri);
    if (prevComps) {
      for (const oldName of prevComps) {
        if (oldName !== name) {
          this.symbols.delete(oldName);
        }
      }
    }

    const dependencies = extractComponentDependencies(root, cancellationToken);
    const symbol: ComponentSymbol = {
      name,
      uri,
      root,
      dependencies,
    };

    this.symbols.set(name, symbol);
    this.uriToComponents.set(uri, new Set([name]));

    return { success: true, diagnostics };
  }

  public unregisterFile(uri: string): void {
    const comps = this.uriToComponents.get(uri);
    if (comps) {
      for (const comp of comps) {
        this.symbols.delete(comp);
      }
      this.uriToComponents.delete(uri);
    }
    this.documentCache.delete(uri);
  }

  public getComponent(name: string): ComponentSymbol | undefined {
    return this.symbols.get(name);
  }

  public hasComponent(name: string): boolean {
    return this.symbols.has(name);
  }

  public getComponentNames(): string[] {
    return Array.from(this.symbols.keys());
  }

  public getFileUriForComponent(name: string): string | undefined {
    return this.symbols.get(name)?.uri;
  }

  public getDocument(uri: string): ProjectDocument | undefined {
    return this.documentCache.get(uri);
  }

  public setDocument(uri: string, doc: ProjectDocument): void {
    this.documentCache.delete(uri);
    this.documentCache.set(uri, doc);
    const MAX_CACHED_DOCUMENTS = 512;
    if (this.documentCache.size > MAX_CACHED_DOCUMENTS) {
      const oldest = this.documentCache.keys().next().value;
      if (oldest !== undefined) this.documentCache.delete(oldest);
    }
  }

  public getDependencies(name: string): string[] {
    return [...(this.symbols.get(name)?.dependencies ?? [])];
  }

  public getDependents(name: string): string[] {
    const dependents: string[] = [];
    for (const [compName, symbol] of this.symbols.entries()) {
      if (symbol.dependencies.includes(name)) {
        dependents.push(compName);
      }
    }
    return dependents;
  }

  public validateGraph(
    entryComponentName?: string,
    projectRevision = 1,
    cancellationToken?: CancellationToken
  ): ProjectGraphValidation {
    const diagnostics: Diagnostic[] = [];

    // 1. Verify all referenced dependencies exist
    for (const [compName, symbol] of this.symbols.entries()) {
      cancellationToken?.throwIfCancelled();
      for (const dep of symbol.dependencies) {
        if (!this.symbols.has(dep)) {
          diagnostics.push({
            id: `diag-missing-dep-${compName}-${dep}`,
            code: DiagnosticCodes.BUILD_DEPENDENCY_ERROR,
            severity: "error",
            impact: "blocking",
            recovery: "needs-user-action",
            origin: "nova-project-model",
            title: "Unresolved component reference",
            message: `Component '${compName}' in '${symbol.uri}' references unknown component '${dep}'.`,
            fingerprint: `fp:${DiagnosticCodes.BUILD_DEPENDENCY_ERROR}:${symbol.uri}:missing-dep:${compName}:${dep}`,
            projectRevision,
            primary: { uri: symbol.uri, start: 0, end: 0 },
          });
        }
      }
    }

    // 2. Cycle detection across the component dependency graph.
    // Iterative white/gray/black DFS: reports the first cycle found while avoiding stack overflow
    // on long dependency chains (recursion depth grows with the number of components).
    const WHITE = 0;
    const GRAY = 1;
    const BLACK = 2;
    const color = new Map<string, number>();
    for (const name of this.symbols.keys()) {
      color.set(name, WHITE);
    }

    const parents = new Map<string, string | null>();
    let cycleStart: string | undefined;
    let cycleEnd: string | undefined;

    for (const rootName of this.symbols.keys()) {
      cancellationToken?.throwIfCancelled();
      if (color.get(rootName) !== WHITE) continue;

      color.set(rootName, GRAY);
      parents.set(rootName, null);
      const stack: Array<{ name: string; nextDep: number }> = [{ name: rootName, nextDep: 0 }];

      while (stack.length > 0) {
        cancellationToken?.throwIfCancelled();
        const frame = stack[stack.length - 1];
        const symbol = this.symbols.get(frame.name);
        const deps = symbol ? symbol.dependencies : [];

        if (frame.nextDep < deps.length) {
          const dep = deps[frame.nextDep++];
          if (!this.symbols.has(dep)) continue;
          const depColor = color.get(dep);
          if (depColor === WHITE) {
            color.set(dep, GRAY);
            parents.set(dep, frame.name);
            stack.push({ name: dep, nextDep: 0 });
          } else if (depColor === GRAY) {
            // Back edge frame.name -> dep closes a cycle.
            cycleStart = dep;
            cycleEnd = frame.name;
            break;
          }
        } else {
          color.set(frame.name, BLACK);
          stack.pop();
        }
      }

      if (cycleStart !== undefined) break;
    }

    if (cycleStart !== undefined && cycleEnd !== undefined) {
      const path: string[] = [cycleEnd];
      let cursor: string = cycleEnd;
      while (cursor !== cycleStart) {
        const parent = parents.get(cursor);
        if (parent === undefined || parent === null) break;
        cursor = parent;
        path.push(cursor);
      }
      path.reverse();
      path.push(cycleStart);
      const renderedCycle = path.join(" -> ");
      const cycleUri = this.symbols.get(cycleStart)?.uri || "";
      diagnostics.push({
        id: `diag-cycle-${cycleStart}`,
        code: DiagnosticCodes.BUILD_DEPENDENCY_ERROR,
        severity: "error",
        impact: "blocking",
        recovery: "needs-user-action",
        origin: "nova-project-model",
        title: "Circular component dependency",
        message: `Circular dependency detected: ${renderedCycle}`,
        fingerprint: `fp:${DiagnosticCodes.BUILD_DEPENDENCY_ERROR}:${cycleUri}:cycle:${renderedCycle}`,
        projectRevision,
        primary: { uri: cycleUri, start: 0, end: 0 },
      });
    }

    // 3. Entry component presence check if specified
    if (entryComponentName && !this.symbols.has(entryComponentName)) {
      diagnostics.push({
        id: `diag-missing-entry-comp-${entryComponentName}`,
        code: DiagnosticCodes.BUILD_DEPENDENCY_ERROR,
        severity: "error",
        impact: "blocking",
        recovery: "needs-user-action",
        origin: "nova-project-model",
        title: "Missing entry component",
        message: `Project entry component '${entryComponentName}' was not found in the project.`,
        fingerprint: `fp:${DiagnosticCodes.BUILD_DEPENDENCY_ERROR}:entry:missing:${entryComponentName}`,
        projectRevision,
        primary: { uri: "", start: 0, end: 0 },
      });
    }

    return {
      valid: diagnostics.length === 0,
      diagnostics,
    };
  }

  public getTopologicalOrder(cancellationToken?: CancellationToken): string[] {
    const visited = new Set<string>();
    const order: string[] = [];

    // Iterative post-order DFS: avoids stack overflow on long dependency chains.
    for (const start of this.symbols.keys()) {
      cancellationToken?.throwIfCancelled();
      if (visited.has(start)) continue;
      const stack: Array<{ name: string; expanded: boolean }> = [{ name: start, expanded: false }];
      while (stack.length > 0) {
        cancellationToken?.throwIfCancelled();
        const frame = stack.pop()!;
        if (frame.expanded) {
          order.push(frame.name);
          continue;
        }
        if (visited.has(frame.name)) continue;
        visited.add(frame.name);
        stack.push({ name: frame.name, expanded: true });
        const symbol = this.symbols.get(frame.name);
        if (symbol) {
          const deps = symbol.dependencies;
          for (let i = deps.length - 1; i >= 0; i--) {
            const dep = deps[i];
            if (this.symbols.has(dep) && !visited.has(dep)) {
              stack.push({ name: dep, expanded: false });
            }
          }
        }
      }
    }

    return order;
  }

  public clear(): void {
    this.symbols.clear();
    this.uriToComponents.clear();
    this.documentCache.clear();
  }
}

export * from "./component-sdk.js";
export * from "./theme-presets.js";
export * from "./contracts.js";

