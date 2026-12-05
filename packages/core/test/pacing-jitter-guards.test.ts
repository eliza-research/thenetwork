import { describe, expect, test } from "vitest";
import { Rng } from "../src/rng.ts";
import {
  decorrelatedJitterDelayMs,
  fullJitterDelayMs,
  poissonSpacingMs,
} from "../src/pacing/jitter.ts";

describe("pacing jitter non-finite input guards", () => {
  test("fullJitterDelayMs always returns a finite non-negative delay on NaN/Infinity inputs", () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const a = fullJitterDelayMs("seed", bad, 100, 1_000);
      const b = fullJitterDelayMs("seed", 2, bad, 1_000);
      const c = fullJitterDelayMs("seed", 2, 100, bad);
      for (const v of [a, b, c]) {
        expect(Number.isFinite(v)).toBe(true);
        expect(v).toBeGreaterThanOrEqual(0);
      }
    }
  });

  test("decorrelatedJitterDelayMs always returns a finite delay on NaN/Infinity inputs", () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const a = decorrelatedJitterDelayMs("seed", bad, 100, 1_000, 1);
      const b = decorrelatedJitterDelayMs("seed", 200, bad, 1_000, 1);
      const c = decorrelatedJitterDelayMs("seed", 200, 100, bad, 1);
      const d = decorrelatedJitterDelayMs("seed", 200, 100, 1_000, bad);
      for (const v of [a, b, c, d]) {
        expect(Number.isFinite(v)).toBe(true);
        expect(v).toBeGreaterThanOrEqual(1);
      }
    }
  });

  test("poissonSpacingMs always returns a finite positive spacing on NaN/Infinity inputs", () => {
    const rng = new Rng(42);
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const a = poissonSpacingMs(rng, bad, 0.4, 2.5);
      const b = poissonSpacingMs(rng, 1_000, bad, 2.5);
      const c = poissonSpacingMs(rng, 1_000, 0.4, bad);
      for (const v of [a, b, c]) {
        expect(Number.isFinite(v)).toBe(true);
        expect(v).toBeGreaterThanOrEqual(0);
      }
    }
  });
});
