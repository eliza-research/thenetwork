import { describe, expect, test } from "vitest";
import { Rng } from "../src/rng.ts";
import { decorrelatedJitterDelayMs, fullJitterDelayMs, poissonSpacingMs } from "../src/pacing/index.ts";

describe("jitter delays with non-finite inputs", () => {
  test("full jitter stays finite and inside the ceiling", () => {
    const nanBase = fullJitterDelayMs("msg", 1, Number.NaN, 30_000);
    expect(Number.isFinite(nanBase)).toBe(true);
    expect(nanBase).toBeGreaterThanOrEqual(0);
    expect(nanBase).toBeLessThanOrEqual(1);

    const nanAttempt = fullJitterDelayMs("msg", Number.NaN, 30_000, 30 * 60_000);
    expect(nanAttempt).toBeGreaterThanOrEqual(0);
    expect(nanAttempt).toBeLessThanOrEqual(30_000);

    const infinite = fullJitterDelayMs("msg", 3, Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY);
    expect(Number.isFinite(infinite)).toBe(true);
    expect(infinite).toBeLessThanOrEqual(1);
  });

  test("decorrelated jitter stays finite and inside the ceiling", () => {
    const nanPrev = decorrelatedJitterDelayMs("msg", Number.NaN, 10_000, 120_000);
    expect(nanPrev).toBeGreaterThanOrEqual(10_000);
    expect(nanPrev).toBeLessThanOrEqual(30_000);

    expect(decorrelatedJitterDelayMs("msg", 30_000, Number.NaN, Number.NaN)).toBe(1);
  });

  test("poisson spacing stays finite and inside the factor band", () => {
    const nanMean = poissonSpacingMs(new Rng(42), Number.NaN);
    expect(Number.isFinite(nanMean)).toBe(true);
    expect(nanMean).toBeGreaterThanOrEqual(0);
    expect(nanMean).toBeLessThanOrEqual(3);

    const nanFactors = poissonSpacingMs(new Rng(42), 10_000, Number.NaN, Number.NaN);
    expect(nanFactors).toBeGreaterThanOrEqual(4_000);
    expect(nanFactors).toBeLessThanOrEqual(25_000);
  });

  test("finite inputs keep the existing ceilings", () => {
    const full = fullJitterDelayMs("msg-1", 3, 30_000, 30 * 60_000);
    expect(full).toBeGreaterThanOrEqual(0);
    expect(full).toBeLessThanOrEqual(120_000);

    const decorrelated = decorrelatedJitterDelayMs("msg-1", 30_000, 10_000, 120_000);
    expect(decorrelated).toBeGreaterThanOrEqual(10_000);
    expect(decorrelated).toBeLessThanOrEqual(90_000);
  });
});
