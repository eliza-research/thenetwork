import { describe, expect, test } from "vitest";
import { identityRatios, type ArmResult } from "../src/apps/slop/packEval.ts";

const arm = (seeds: number[], identity: Record<string, { n: number; proposals: number; dates: number }>) =>
  ({ arm: "test", seeds, metrics: [], extra: [{ identity }] }) as unknown as ArmResult;

describe("identityRatios with no proposals overall", () => {
  test("reports a zero ratio instead of NaN, and keeps normal ratios", () => {
    const zero = identityRatios(arm([1], { a: { n: 10, proposals: 0, dates: 0 }, b: { n: 10, proposals: 0, dates: 0 } }));
    expect(zero.byGroup.a?.ratio).toBe(0);
    expect(zero.byGroup.b?.ratio).toBe(0);
    expect(zero.min).toBe(0);
    const normal = identityRatios(arm([1], { a: { n: 10, proposals: 10, dates: 1 }, b: { n: 10, proposals: 30, dates: 3 } }));
    expect(normal.byGroup.a?.ratio).toBe(0.5);
    expect(normal.byGroup.b?.ratio).toBe(1.5);
    expect(normal.min).toBe(0.5);
    const noSeeds = identityRatios(arm([], { a: { n: 10, proposals: 0, dates: 0 } }));
    expect(Number.isFinite(noSeeds.byGroup.a?.n)).toBe(true);
    expect(noSeeds.min).toBe(0);
  });
});
