import { describe, it, expect } from "vitest";
import {
  parseSpringEasing,
  springSamples,
  springToLinearEasing,
  resolveAnimationEasing,
  isSpringEasing,
  compileMotionToCss,
  compileMotionToWaapi,
  validateMotion,
} from "@nova/motion";

describe("parseSpringEasing", () => {
  it("parses spring(tension), spring(tension, friction) and spring(tension, friction, mass)", () => {
    expect(parseSpringEasing("spring(170)")).toEqual({ tension: 170, friction: 26, mass: 1 });
    expect(parseSpringEasing("spring(170, 12)")).toEqual({ tension: 170, friction: 12, mass: 1 });
    expect(parseSpringEasing("spring( 170 , 12 , 0.5 )")).toEqual({ tension: 170, friction: 12, mass: 0.5 });
  });

  it("rejects everything that is not a spring", () => {
    expect(parseSpringEasing("ease")).toBeUndefined();
    expect(parseSpringEasing("spring()")).toBeUndefined();
    expect(parseSpringEasing("spring(-5)")).toBeUndefined();
    expect(parseSpringEasing("spring(0)")).toBeUndefined();
    expect(parseSpringEasing("spring(170, -1)")).toBeUndefined();
    expect(parseSpringEasing("spring(170, 26, 0)")).toBeUndefined();
    expect(parseSpringEasing(undefined)).toBeUndefined();
  });
});

describe("springSamples", () => {
  it("starts at rest and lands exactly on the target", () => {
    const samples = springSamples({ tension: 170, friction: 26, mass: 1 }, 800, 48);
    expect(samples[0]).toBe(0);
    expect(samples[samples.length - 1]).toBe(1);
  });

  it("an underdamped spring overshoots and settles back", () => {
    const samples = springSamples({ tension: 170, friction: 10, mass: 1 }, 800, 48);
    const peak = Math.max(...samples);
    expect(peak).toBeGreaterThan(1);
  });

  it("a heavily damped spring never overshoots", () => {
    const samples = springSamples({ tension: 170, friction: 200, mass: 1 }, 800, 48);
    expect(Math.max(...samples)).toBeLessThanOrEqual(1.0001);
  });
});

describe("springToLinearEasing / resolveAnimationEasing", () => {
  it("emits a linear() timing function with one stop per sample", () => {
    const easing = springToLinearEasing({ tension: 170, friction: 26, mass: 1 }, 800, 24);
    expect(easing.startsWith("linear(")).toBe(true);
    expect(easing.endsWith(")")).toBe(true);
    const stops = easing.slice("linear(".length, -1).split(", ");
    expect(stops).toHaveLength(25);
    expect(stops[0]).toBe("0%");
    expect(stops[stops.length - 1]).toBe("100%");
  });

  it("resolves a spring easing into linear() and passes CSS easings through", () => {
    expect(resolveAnimationEasing("spring(170, 12)", 800).startsWith("linear(")).toBe(true);
    expect(resolveAnimationEasing("ease-in-out", 800)).toBe("ease-in-out");
    expect(resolveAnimationEasing(undefined, 800)).toBe("ease");
  });

  it("answers isSpringEasing for the compiler's bookkeeping", () => {
    expect(isSpringEasing("spring(170)")).toBe(true);
    expect(isSpringEasing("ease")).toBe(false);
  });
});

describe("spring in the compiled motion", () => {
  const motion = {
    animations: [
      {
        name: "bounceIn",
        keyframes: [{ offset: 0, properties: { opacity: 0 } }, { offset: 1, properties: { opacity: 1 } }],
        duration: "0.6s",
        easing: "spring(170, 12)",
        trigger: "load" as const,
      },
    ],
  };

  it("the CSS shorthand carries the sampled linear() easing", () => {
    const css = compileMotionToCss(motion);
    expect(css).toContain("linear(0%");
    expect(css).not.toContain("spring(170");
  });

  it("the WAAPI config carries the sampled linear() easing too", () => {
    const config = compileMotionToWaapi(motion);
    expect(config.bounceIn.options.easing.startsWith("linear(")).toBe(true);
  });

  it("validation accepts a spring easing without diagnostics", () => {
    const result = validateMotion(motion);
    expect(result.valid).toBe(true);
  });
});
