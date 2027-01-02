import { describe, expect, test } from "vitest";
import { Rng } from "../src/rng.ts";

describe("Rng.weighted invalid weights", () => {
  test("a NaN weight is ignored instead of making the last item always win", () => {
    for (let i = 0; i < 50; i++) {
      expect(new Rng(i).weighted([["a", 1], ["b", Number.NaN]] as const)).toBe("a");
    }
  });

  test("zero, negative, and empty weight lists throw instead of silently picking", () => {
    expect(() => new Rng(1).weighted([["a", 0], ["b", 0]] as const)).toThrow(/positive finite/);
    expect(() => new Rng(1).weighted([["a", -1]] as const)).toThrow(/positive finite/);
    expect(() => new Rng(1).weighted([])).toThrow(/positive finite/);
  });

  test("two huge equal weights split instead of overflowing the total to Infinity", () => {
    const counts = { a: 0, b: 0 };
    for (let i = 0; i < 400; i++) counts[new Rng(i).weighted([["a", 1e308], ["b", 1e308]] as const)]++;
    expect(counts.a).toBeGreaterThan(120);
    expect(counts.b).toBeGreaterThan(120);
  });

  test("ordinary weights keep their proportions and determinism", () => {
    const counts = { a: 0, b: 0 };
    for (let i = 0; i < 400; i++) counts[new Rng(i).weighted([["a", 3], ["b", 1]] as const)]++;
    expect(counts.a).toBeGreaterThan(240);
    expect(counts.a).toBeLessThan(360);
    expect(new Rng(42).weighted([["a", 1], ["b", 1]] as const))
      .toBe(new Rng(42).weighted([["a", 1], ["b", 1]] as const));
  });
});
