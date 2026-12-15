import { describe, expect, test } from "vitest";
import { solveChooSiowIPFP } from "../src/sinkhorn.ts";
import type { MemberId } from "@thenetwork/core";

const a = "a" as MemberId;
const b = "b" as MemberId;

describe("solveChooSiowIPFP tiny budgets", () => {
  test("a sub-micro budget is spent as itself, not rounded up to 1e-6", () => {
    const budget = 1e-9;
    const res = solveChooSiowIPFP(
      [{ a, b, surplus: 0 }],
      new Map([[a, budget], [b, budget]]),
    );
    const mass = [...res.mu.values()][0] ?? 0;
    expect(mass).toBeGreaterThan(0);
    // Matched plus unmatched mass is the member's budget, not a thousand times it.
    expect(mass + (res.unmatchedMass.get(a) ?? 0)).toBeLessThanOrEqual(budget * 1.01);
    expect(mass + (res.unmatchedMass.get(b) ?? 0)).toBeLessThanOrEqual(budget * 1.01);
  });

  test("an ordinary budget still equilibrates", () => {
    const res = solveChooSiowIPFP([{ a, b, surplus: 0 }], new Map([[a, 1], [b, 1]]));
    const mass = [...res.mu.values()][0] ?? 0;
    expect(mass).toBeGreaterThan(0);
    expect(mass + (res.unmatchedMass.get(a) ?? 0)).toBeCloseTo(1, 2);
  });
});
