/**
 * @nova/motion — the Nova motion engine.
 *
 * Defines the project-level motion document (keyframes + animation definitions),
 * validates it, and compiles it to real CSS `@keyframes`/`animation` rules, an
 * equivalent Web Animations API (WAAPI) description, and a small runtime that
 * drives event/scroll triggers. Motion never executes untrusted author code: only
 * declarative property values are emitted, always sanitized.
 *
 * Reference: research docs/ROADMAP_STATUS.md §5.4 (GAP-MOT-01..04).
 */

import { Diagnostic, DiagnosticCodes } from "@nova/diagnostics";

// ---------------------------------------------------------------------------
// Model
// ---------------------------------------------------------------------------

/** Supported animation triggers. */
export const MOTION_TRIGGERS = ["load", "scroll", "hover", "click", "focus"] as const;
export type MotionTrigger = (typeof MOTION_TRIGGERS)[number];

export interface Keyframe {
  /** Position in the timeline: a 0..1 fraction, or a percentage string ("50%"). */
  offset: number | string;
  /** CSS property → value(s) to animate at this keyframe. */
  properties: Record<string, string | number>;
  /** Optional per-keyframe timing function. */
  easing?: string;
}

export interface AnimationDef {
  /** Unique animation name (a CSS-identifier-safe token). */
  name: string;
  keyframes: Keyframe[];
  /** Duration in milliseconds (number) or a CSS time string ("0.3s", "300ms"). */
  duration: number | string;
  /** Delay in milliseconds or a CSS time string. */
  delay?: number | string;
  /** Default timing function for the whole animation. */
  easing?: string;
  /** Iteration count; `"infinite"` loops forever. */
  iterations?: number | "infinite";
  direction?: "normal" | "reverse" | "alternate" | "alternate-reverse";
  fill?: "none" | "forwards" | "backwards" | "both";
  /** What starts the animation. Defaults to `"load"`. */
  trigger?: MotionTrigger;
}

export interface MotionDocument {
  animations: AnimationDef[];
}

// ---------------------------------------------------------------------------
// Sanitizers (local, to avoid a dependency on the web engine)
// ---------------------------------------------------------------------------

const CSS_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_-]*$/;
const CSS_PROP_RE = /^-?[A-Za-z][A-Za-z0-9-]*$/;
const PERCENT_RE = /^\d+(?:\.\d+)?%$/;

function sanitizeIdent(name: string): string {
  return String(name).replace(/[^A-Za-z0-9_-]/g, "-");
}

function sanitizeCssValue(value: string | number): string {
  const str = String(value).trim();
  if (
    /javascript\s*:/i.test(str) ||
    /expression\s*\(/i.test(str) ||
    /url\s*\(\s*['"]?(?:data|javascript|vbscript):/i.test(str)
  ) {
    return "initial";
  }
  return str.replace(/[;"'{}<>]/g, "").replace(/\/\*/g, "");
}

function sanitizeCssProperty(prop: string): string | null {
  const trimmed = String(prop).trim();
  if (!CSS_PROP_RE.test(trimmed)) return null;
  return trimmed;
}

// ---------------------------------------------------------------------------
// Performance classification (GAP-MOT-04)
// ---------------------------------------------------------------------------

/**
 * Properties whose animation stays on the compositor and is cheap. Everything
 * else is treated as potentially triggering layout/paint (NOVA-PERF-9002).
 */
export const COMPOSITOR_FRIENDLY_PROPERTIES = new Set([
  "transform",
  "opacity",
  "filter",
  "backdrop-filter",
  "color",
  "background-color",
  "border-color",
]);

export function isExpensiveMotionProperty(prop: string): boolean {
  return !COMPOSITOR_FRIENDLY_PROPERTIES.has(prop.trim().toLowerCase());
}

/** Returns the (deduplicated, sorted) expensive properties used by an animation. */
export function expensivePropertiesOf(anim: AnimationDef): string[] {
  const found = new Set<string>();
  for (const kf of anim.keyframes) {
    for (const prop of Object.keys(kf.properties || {})) {
      if (isExpensiveMotionProperty(prop)) found.add(prop.trim().toLowerCase());
    }
  }
  return [...found].sort();
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

export interface MotionValidationResult {
  valid: boolean;
  motion?: MotionDocument;
  diagnostics: Diagnostic[];
}

function motDiagnostic(
  code: string,
  severity: "error" | "warning",
  title: string,
  message: string,
  uri: string,
  revision: number,
  fingerprintKey: string
): Diagnostic {
  return {
    id: `diag-motion-${fingerprintKey}`,
    code,
    severity,
    impact: severity === "error" ? "blocking" : "degraded",
    recovery: severity === "error" ? "needs-user-action" : "continue",
    origin: "nova-motion",
    title,
    message,
    fingerprint: `fp:${code}:${uri}:${fingerprintKey}`,
    projectRevision: revision,
    primary: { uri, start: 0, end: 0 },
    tags: code === DiagnosticCodes.PERF_EXPENSIVE_ANIMATION ? ["performance"] : undefined,
  };
}

function isValidDuration(value: unknown): boolean {
  if (typeof value === "number") return Number.isFinite(value) && value >= 0;
  if (typeof value === "string") return /^\d+(?:\.\d+)?(ms|s)$/.test(value.trim());
  return false;
}

/**
 * Validates an arbitrary value (typically `nova.project.json`'s `motion` field)
 * into a `MotionDocument`. Invalid input never throws; it produces diagnostics.
 */
export function validateMotion(
  raw: unknown,
  uri = "nova.project.json",
  projectRevision = 1
): MotionValidationResult {
  const diagnostics: Diagnostic[] = [];
  if (raw === undefined || raw === null) {
    return { valid: true, motion: { animations: [] }, diagnostics };
  }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    diagnostics.push(
      motDiagnostic(
        DiagnosticCodes.MOT_INVALID_KEYFRAME,
        "error",
        "Malformed motion document",
        "The `motion` field must be an object with an `animations` array.",
        uri,
        projectRevision,
        "shape"
      )
    );
    return { valid: false, diagnostics };
  }

  const doc = raw as { animations?: unknown };
  if (doc.animations !== undefined && !Array.isArray(doc.animations)) {
    diagnostics.push(
      motDiagnostic(
        DiagnosticCodes.MOT_INVALID_KEYFRAME,
        "error",
        "Malformed motion document",
        "`motion.animations` must be an array.",
        uri,
        projectRevision,
        "animations-shape"
      )
    );
    return { valid: false, diagnostics };
  }

  const animations: AnimationDef[] = [];
  const seen = new Set<string>();
  const rawAnimations = Array.isArray(doc.animations) ? doc.animations : [];

  rawAnimations.forEach((entry, index) => {
    if (typeof entry !== "object" || entry === null) {
      diagnostics.push(
        motDiagnostic(
          DiagnosticCodes.MOT_INVALID_KEYFRAME,
          "error",
          "Malformed animation",
          `Animation at index ${index} must be an object.`,
          uri,
          projectRevision,
          `anim-${index}-shape`
        )
      );
      return;
    }
    const a = entry as Record<string, unknown>;
    const name = typeof a.name === "string" ? a.name.trim() : "";
    if (!name || !CSS_IDENT_RE.test(name)) {
      diagnostics.push(
        motDiagnostic(
          DiagnosticCodes.MOT_INVALID_KEYFRAME,
          "error",
          "Invalid animation name",
          `Animation at index ${index} needs a valid CSS-identifier name (letters, digits, '-', '_').`,
          uri,
          projectRevision,
          `anim-${index}-name`
        )
      );
      return;
    }
    if (seen.has(name)) {
      diagnostics.push(
        motDiagnostic(
          DiagnosticCodes.MOT_DUPLICATE_ANIMATION,
          "warning",
          "Duplicate animation name",
          `Animation name '${name}' is defined more than once; the last definition wins.`,
          uri,
          projectRevision,
          `anim-dup-${name}`
        )
      );
    }
    seen.add(name);

    if (!isValidDuration(a.duration)) {
      diagnostics.push(
        motDiagnostic(
          DiagnosticCodes.MOT_INVALID_KEYFRAME,
          "error",
          "Invalid animation duration",
          `Animation '${name}' has an invalid duration (use milliseconds or a CSS time like "0.3s").`,
          uri,
          projectRevision,
          `anim-${name}-duration`
        )
      );
      return;
    }

    const delay = (a as { delay?: unknown }).delay;
    if (delay !== undefined && !isValidDuration(delay)) {
      diagnostics.push(
        motDiagnostic(
          DiagnosticCodes.MOT_INVALID_KEYFRAME,
          "error",
          "Invalid animation delay",
          `Animation '${name}' has an invalid delay (use milliseconds or a CSS time like "0.2s").`,
          uri,
          projectRevision,
          `anim-${name}-delay`
        )
      );
      return;
    }

    const triggerRaw = a.trigger === undefined ? "load" : a.trigger;
    if (typeof triggerRaw !== "string" || !(MOTION_TRIGGERS as readonly string[]).includes(triggerRaw)) {
      diagnostics.push(
        motDiagnostic(
          DiagnosticCodes.MOT_INVALID_TRIGGER,
          "warning",
          "Invalid animation trigger",
          `Animation '${name}' uses an unknown trigger; defaulting to "load". Supported: ${MOTION_TRIGGERS.join(", ")}.`,
          uri,
          projectRevision,
          `anim-${name}-trigger`
        )
      );
    }
    const trigger: MotionTrigger = (MOTION_TRIGGERS as readonly string[]).includes(String(triggerRaw))
      ? (triggerRaw as MotionTrigger)
      : "load";

    if (!Array.isArray(a.keyframes) || a.keyframes.length === 0) {
      diagnostics.push(
        motDiagnostic(
          DiagnosticCodes.MOT_INVALID_KEYFRAME,
          "error",
          "Missing keyframes",
          `Animation '${name}' must define at least one keyframe.`,
          uri,
          projectRevision,
          `anim-${name}-keyframes`
        )
      );
      return;
    }

    const keyframes: Keyframe[] = [];
    let keyframeError = false;
    a.keyframes.forEach((kf, kIndex) => {
      if (typeof kf !== "object" || kf === null) {
        keyframeError = true;
        diagnostics.push(
          motDiagnostic(
            DiagnosticCodes.MOT_INVALID_KEYFRAME,
            "error",
            "Malformed keyframe",
            `Animation '${name}' keyframe ${kIndex} must be an object.`,
            uri,
            projectRevision,
            `anim-${name}-kf-${kIndex}`
          )
        );
        return;
      }
      const frame = kf as Record<string, unknown>;
      const offset = frame.offset;
      const offsetValid =
        (typeof offset === "number" && Number.isFinite(offset) && offset >= 0 && offset <= 1) ||
        (typeof offset === "string" && (offset === "from" || offset === "to" || PERCENT_RE.test(offset)));
      if (!offsetValid) {
        keyframeError = true;
        diagnostics.push(
          motDiagnostic(
            DiagnosticCodes.MOT_INVALID_KEYFRAME,
            "error",
            "Invalid keyframe offset",
            `Animation '${name}' keyframe ${kIndex} has an invalid offset (use 0..1, "0%".."100%", "from" or "to").`,
            uri,
            projectRevision,
            `anim-${name}-kf-${kIndex}-offset`
          )
        );
      }
      const props = frame.properties;
      if (typeof props !== "object" || props === null || Array.isArray(props) || Object.keys(props).length === 0) {
        keyframeError = true;
        diagnostics.push(
          motDiagnostic(
            DiagnosticCodes.MOT_INVALID_KEYFRAME,
            "error",
            "Empty keyframe",
            `Animation '${name}' keyframe ${kIndex} must set at least one property.`,
            uri,
            projectRevision,
            `anim-${name}-kf-${kIndex}-props`
          )
        );
        return;
      }
      const cleanProps: Record<string, string | number> = {};
      for (const [p, v] of Object.entries(props as Record<string, unknown>)) {
        if (sanitizeCssProperty(p) === null) {
          keyframeError = true;
          diagnostics.push(
            motDiagnostic(
              DiagnosticCodes.MOT_INVALID_KEYFRAME,
              "error",
              "Invalid keyframe property",
              `Animation '${name}' keyframe ${kIndex} animates an invalid property name '${p}'.`,
              uri,
              projectRevision,
              `anim-${name}-kf-${kIndex}-prop-${p}`
            )
          );
          continue;
        }
        cleanProps[p] = typeof v === "number" ? v : String(v);
      }
      keyframes.push({
        offset: offset as number | string,
        properties: cleanProps,
        easing: typeof frame.easing === "string" ? frame.easing : undefined,
      });
    });

    if (keyframeError) return;

    const def: AnimationDef = {
      name,
      keyframes,
      duration: a.duration as number | string,
      delay: (a.delay as number | string | undefined) ?? 0,
      easing: typeof a.easing === "string" ? a.easing : "ease",
      iterations:
        a.iterations === "infinite"
          ? "infinite"
          : typeof a.iterations === "number" && a.iterations >= 0
            ? a.iterations
            : 1,
      direction:
        typeof a.direction === "string" &&
        ["normal", "reverse", "alternate", "alternate-reverse"].includes(a.direction)
          ? (a.direction as AnimationDef["direction"])
          : "normal",
      fill:
        typeof a.fill === "string" && ["none", "forwards", "backwards", "both"].includes(a.fill)
          ? (a.fill as AnimationDef["fill"])
          : "none",
      trigger,
    };

    // GAP-MOT-04: warn about animations that are likely to be expensive.
    const expensive = expensivePropertiesOf(def);
    if (expensive.length > 0) {
      diagnostics.push(
        motDiagnostic(
          DiagnosticCodes.PERF_EXPENSIVE_ANIMATION,
          "warning",
          "Expensive animation",
          `Animation '${name}' animates ${expensive.join(", ")} which can trigger layout/paint; prefer transform and opacity.`,
          uri,
          projectRevision,
          `anim-${name}-expensive`
        )
      );
    }

    animations.push(def);
  });

  const valid = !diagnostics.some((d) => d.severity === "error");
  return { valid, motion: { animations }, diagnostics };
}

// ---------------------------------------------------------------------------
// Compilation helpers
// ---------------------------------------------------------------------------

export function keyframesName(name: string): string {
  return `nv-kf-${sanitizeIdent(name)}`;
}

export function animationPlayClassName(name: string): string {
  return `nv-anim-play-${sanitizeIdent(name)}`;
}

/** The HTML attribute used to associate an element with one or more animations. */
export const MOTION_ATTR = "data-nv-anim";

const CSS_ANIMATION_KEYWORDS = new Set([
  "ease",
  "linear",
  "ease-in",
  "ease-out",
  "ease-in-out",
  "step-start",
  "step-end",
  "infinite",
  "normal",
  "reverse",
  "alternate",
  "alternate-reverse",
  "forwards",
  "backwards",
  "both",
  "none",
  "running",
  "paused",
]);

/**
 * Parse the `animation` element attribute into a list of animation names.
 * Accepts a comma- or whitespace-separated list; CSS timing keywords and time
 * values (`0.3s`, `300ms`) are ignored so `"fadeIn 0.3s ease"` yields `["fadeIn"]`.
 */
export function parseAnimationNames(value: string | number | boolean | undefined): string[] {
  if (value === undefined || value === null) return [];
  return String(value)
    .split(/[,\s]+/)
    .map((s) => s.trim())
    .filter(
      (s) =>
        s.length > 0 &&
        CSS_IDENT_RE.test(s) &&
        !CSS_ANIMATION_KEYWORDS.has(s.toLowerCase()) &&
        !/^\d/.test(s)
    );
}

// ---------------------------------------------------------------------------
// Spring easing (the motion model gains a spring)
// ---------------------------------------------------------------------------

/** The parameters a `spring(...)` easing carries. */
export interface SpringParams {
  /** Stiffness (the pull toward the target). Default 170. */
  tension: number;
  /** Damping (how quickly the oscillation dies). Default 26. */
  friction: number;
  /** Inertia. Default 1. */
  mass: number;
}

const SPRING_EASING_RE = /^spring\(\s*([0-9.]+)\s*(?:,\s*([0-9.]+)\s*(?:,\s*([0-9.]+)\s*)?)?\)$/;

/** Parses an `spring(tension, friction, mass)` easing string; undefined otherwise. */
export function parseSpringEasing(easing: string | undefined): SpringParams | undefined {
  if (!easing) return undefined;
  const m = SPRING_EASING_RE.exec(easing.trim());
  if (!m) return undefined;
  const tension = parseFloat(m[1]);
  const friction = m[2] !== undefined ? parseFloat(m[2]) : 26;
  const mass = m[3] !== undefined ? parseFloat(m[3]) : 1;
  if (!Number.isFinite(tension) || !Number.isFinite(friction) || !Number.isFinite(mass)) return undefined;
  if (tension <= 0 || friction < 0 || mass <= 0) return undefined;
  return { tension, friction, mass };
}

/**
 * Samples the unit step response of a damped harmonic oscillator (the
 * physics spring) with semi-implicit Euler over `durationMs`. The samples
 * are the easing's progress at equal time steps; an underdamped spring
 * overshoots past 1 and settles back.
 */
export function springSamples(params: SpringParams, durationMs = 800, sampleCount = 48): number[] {
  const tension = Math.min(params.tension, 100000);
  const friction = Math.max(params.friction, 0);
  const mass = Math.min(Math.max(params.mass, 0.01), 1000);
  const dt = Math.max(durationMs, 1) / 1000 / sampleCount;
  // A stiff damper makes the naive step explode (friction*dt/m > 1); the
  // integration is substepped until every substep is stable.
  const maxStep = (0.5 * mass) / (friction + tension * dt * 0.25 + 1e-9);
  const substeps = Math.max(1, Math.ceil(dt / Math.min(dt, Math.max(maxStep, 1e-6))));
  const step = dt / substeps;
  let x = 0;
  let v = 0;
  const out: number[] = [0];
  for (let i = 0; i < sampleCount; i += 1) {
    for (let s = 0; s < substeps; s += 1) {
      // Semi-implicit Euler: velocity first, then position — deterministic.
      v += (tension * (1 - x) - friction * v) * (step / mass);
      x += v * step;
    }
    out.push(x);
  }
  // The easing must land exactly on its target whatever the parameters.
  out[out.length - 1] = 1;
  return out;
}

/** A sampled easing as the CSS/WAAPI `linear(...)` timing function. */
export function springToLinearEasing(params: SpringParams, durationMs = 800, sampleCount = 48): string {
  const samples = springSamples(params, durationMs, sampleCount);
  const stops = samples.map((s) => `${Math.round(s * 10000) / 100}%`);
  return `linear(${stops.join(", ")})`;
}

/**
 * The animation's timing function for CSS and WAAPI: a `spring(...)`
 * easing becomes a sampled `linear(...)`; anything else passes through.
 */
export function resolveAnimationEasing(
  easing: string | undefined,
  durationMs = 800
): string {
  const spring = parseSpringEasing(easing);
  if (spring) return springToLinearEasing(spring, durationMs);
  return easing || "ease";
}

/** True when the easing string is a spring() spec (kept verbatim in output). */
export function isSpringEasing(easing: string | undefined): boolean {
  return parseSpringEasing(easing) !== undefined;
}

function toMs(value: number | string | undefined, fallback = 0): number {
  if (value === undefined) return fallback;
  if (typeof value === "number") return value >= 0 ? value : fallback;
  const m = /^(\d+(?:\.\d+)?)(ms|s)$/.exec(value.trim());
  if (!m) return fallback;
  const n = parseFloat(m[1]);
  return m[2] === "s" ? n * 1000 : n;
}

function offsetFraction(offset: number | string): number {
  if (typeof offset === "number") return offset;
  if (offset === "from") return 0;
  if (offset === "to") return 1;
  const n = parseFloat(offset);
  return Number.isFinite(n) ? n / 100 : 0;
}

function offsetToPercent(offset: number | string): string {
  if (typeof offset === "number") return `${Math.round(offset * 10000) / 100}%`;
  if (offset === "from") return "0%";
  if (offset === "to") return "100%";
  return offset;
}

function animationShorthand(anim: AnimationDef): string {
  const duration = typeof anim.duration === "number" ? `${anim.duration}ms` : anim.duration;
  const delay = toMs(anim.delay, 0);
  const iterations = anim.iterations === "infinite" ? "infinite" : String(anim.iterations ?? 1);
  const parts = [
    keyframesName(anim.name),
    duration,
    resolveAnimationEasing(anim.easing, toMs(anim.duration, 800)),
    `${delay}ms`,
    iterations,
    anim.direction || "normal",
    anim.fill || "none",
  ];
  return parts.join(" ");
}

/**
 * Compiles a motion document into CSS text: `@keyframes`, per-trigger animation
 * activation rules, and a `prefers-reduced-motion` guard (GAP-MOT-04).
 */
export function compileMotionToCss(motion: MotionDocument | undefined): string {
  if (!motion || motion.animations.length === 0) return "";
  const blocks: string[] = [];

  for (const anim of motion.animations) {
    const frames: string[] = [];
    const sorted = [...anim.keyframes].sort(
      (a, b) => offsetFraction(a.offset) - offsetFraction(b.offset)
    );
    for (const kf of sorted) {
      const decls = Object.entries(kf.properties)
        .map(([p, v]) => `${p}: ${sanitizeCssValue(v)}`)
        .join("; ");
      const easing = kf.easing
        ? `animation-timing-function: ${sanitizeCssValue(resolveAnimationEasing(kf.easing, toMs(anim.duration, 800)))}; `
        : "";
      frames.push(`${offsetToPercent(kf.offset)} { ${easing}${decls} }`);
    }
    blocks.push(`@keyframes ${keyframesName(anim.name)} { ${frames.join(" ")} }`);
  }

  const activation: string[] = [];
  for (const anim of motion.animations) {
    const base = `[${MOTION_ATTR}~="${sanitizeIdent(anim.name)}"]`;
    const shorthand = animationShorthand(anim);
    switch (anim.trigger) {
      case "hover":
        activation.push(`${base}:hover { animation: ${shorthand}; }`);
        break;
      case "focus":
        activation.push(`${base}:focus { animation: ${shorthand}; }`);
        activation.push(`${base}:focus-visible { animation: ${shorthand}; }`);
        break;
      case "click":
      case "scroll":
        activation.push(`${base}.${animationPlayClassName(anim.name)} { animation: ${shorthand}; }`);
        break;
      case "load":
      default:
        activation.push(`${base} { animation: ${shorthand}; }`);
        break;
    }
  }
  blocks.push(...activation);

  // GAP-MOT-04: honour reduced-motion by disabling all Nova animations.
  const disabled = motion.animations.map((a) => `[${MOTION_ATTR}~="${sanitizeIdent(a.name)}"]`).join(", ");
  blocks.push(
    `@media (prefers-reduced-motion: reduce) { ${disabled} { animation: none !important; } }`
  );

  return blocks.join("\n");
}

export interface WaapiAnimationConfig {
  keyframes: Array<{ offset: number; easing?: string; properties: Record<string, string | number> }>;
  options: {
    duration: number;
    delay: number;
    easing: string;
    iterations: number | "infinite";
    direction: string;
    fill: string;
    trigger: MotionTrigger;
    name: string;
  };
}

/** Compiles a motion document into a WAAPI-ready description (for the runtime). */
export function compileMotionToWaapi(motion: MotionDocument | undefined): Record<string, WaapiAnimationConfig> {
  const out: Record<string, WaapiAnimationConfig> = {};
  if (!motion) return out;
  for (const anim of motion.animations) {
    const durationMs = toMs(anim.duration, 800);
    out[anim.name] = {
      keyframes: anim.keyframes.map((kf) => ({
        offset: typeof kf.offset === "number" ? kf.offset : kf.offset === "from" ? 0 : kf.offset === "to" ? 1 : parseFloat(kf.offset) / 100,
        easing: kf.easing ? resolveAnimationEasing(kf.easing, durationMs) : undefined,
        properties: kf.properties,
      })),
      options: {
        duration: durationMs,
        delay: toMs(anim.delay, 0),
        easing: resolveAnimationEasing(anim.easing, durationMs),
        iterations: anim.iterations ?? 1,
        direction: anim.direction || "normal",
        fill: anim.fill || "none",
        trigger: anim.trigger || "load",
        name: anim.name,
      },
    };
  }
  return out;
}

/** True when at least one animation needs JavaScript to run (click/scroll). */
export function motionNeedsRuntime(motion: MotionDocument | undefined): boolean {
  if (!motion) return false;
  return motion.animations.some((a) => a.trigger === "click" || a.trigger === "scroll");
}

/**
 * Returns a self-contained inline `<script>` body that wires click/scroll triggers
 * for a motion document. Returns an empty string when no runtime is needed.
 */
export function compileMotionRuntime(motion: MotionDocument | undefined): string {
  if (!motion || !motionNeedsRuntime(motion)) return "";
  const config = compileMotionToWaapi(motion);
  const triggers: Record<string, MotionTrigger> = {};
  for (const anim of motion.animations) triggers[anim.name] = anim.trigger || "load";
  return `(function(){
  var __novaMotion = ${JSON.stringify(config)};
  var __novaTriggers = ${JSON.stringify(triggers)};
  function play(el, name){
    var cfg = __novaMotion[name]; if(!cfg) return;
    var playClass = 'nv-anim-play-' + name.replace(/[^A-Za-z0-9_-]/g, '-');
    if (el.classList.contains(playClass)) return;
    el.classList.add(playClass);
    if (typeof el.animate === 'function') {
      var frames = cfg.keyframes.map(function(k){ var f = { offset: k.offset }; if (k.easing) f.easing = k.easing; for (var p in k.properties) f[camel(p)] = k.properties[p]; return f; });
      var opts = { duration: cfg.options.duration, delay: cfg.options.delay, easing: cfg.options.easing, iterations: cfg.options.iterations === 'infinite' ? Infinity : cfg.options.iterations, direction: cfg.options.direction, fill: cfg.options.fill };
      try { el.animate(frames, opts); } catch (e) {}
    }
  }
  function camel(p){ return p.replace(/-([a-z])/g, function(_, c){ return c.toUpperCase(); }); }
  function bind(){
    var els = document.querySelectorAll('[${MOTION_ATTR}]');
    for (var i=0;i<els.length;i++){
      var el = els[i];
      var names = (el.getAttribute('${MOTION_ATTR}')||'').split(/[,\\s]+/).filter(Boolean);
      names.forEach(function(name){
        var t = __novaTriggers[name];
        if (t === 'click') { el.addEventListener('click', function(){ play(el, name); }); }
        else if (t === 'scroll') {
          if (typeof IntersectionObserver === 'function') {
            var io = new IntersectionObserver(function(entries){
              entries.forEach(function(en){ if (en.isIntersecting) { play(el, name); io.disconnect(); } });
            }, { threshold: 0.15 });
            io.observe(el);
          } else { play(el, name); }
        }
      });
    }
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bind);
  else bind();
})();`;
}
