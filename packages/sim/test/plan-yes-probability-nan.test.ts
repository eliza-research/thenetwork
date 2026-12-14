import { describe, expect, test } from "vitest";
import { planYesProb } from "../src/plans.ts";

const oracle = { presentIn: () => true, weekCapacity: () => 0.5 } as never;
const persona = { hidden: { adversarial: null, preferredGroupSize: 4, socialEnergy: 0.5 } } as never;
const prob = (like: number, size = 4, recentAsks = 0, primed = false) =>
  planYesProb(oracle, persona, like, size, "nyc" as never, 0, recentAsks, primed);

describe("planYesProb probability bounds", () => {
  test("a NaN input reads as no chance instead of a NaN probability", () => {
    expect(prob(NaN)).toBe(0);
    expect(prob(0.5, NaN)).toBe(0);
    expect(prob(0.5, 4, NaN)).toBe(0);
    expect(prob(NaN, 4, 0, true)).toBe(0);
  });
  test("finite inputs keep a probability inside the unit interval", () => {
    expect(prob(0.5)).toBeGreaterThan(0);
    expect(prob(0.5)).toBeLessThan(1);
    expect(prob(2)).toBeLessThanOrEqual(1);
    expect(prob(-1)).toBeGreaterThanOrEqual(0);
  });
});
