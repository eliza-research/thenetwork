import { describe, expect, test } from "vitest";
import { meanInterval, paired } from "../src/paired.ts";

const alternating = (n: number) => Array.from({ length: n }, (_, i) => (i % 2 ? -1 : 1));
const impliedT = (n: number) => {
  const p = paired(Array.from({ length: n }, () => 0), alternating(n));
  return (p.hi - p.diff) / p.se;
};

describe("paired t critical values past the table", () => {
  test("the 95% critical value does not drop to z at 32 seeds", () => {
    expect(impliedT(31)).toBeCloseTo(2.042, 3);
    expect(impliedT(32)).toBeCloseTo(2.0395, 3);
    expect(impliedT(40)).toBeCloseTo(2.0227, 3);
    expect(impliedT(60)).toBeCloseTo(2.001, 3);
    expect(impliedT(120)).toBeCloseTo(1.98, 3);
    expect(impliedT(32)).toBeGreaterThan(1.96);
  });

  test("meanInterval at 32 seeds uses the t value, not z", () => {
    expect(meanInterval(alternating(32))).toBe("0 per seed (95% CI -0.37 to 0.37, n 32 seeds)");
  });

  test("the MDE term also keeps its t value past 31 seeds", () => {
    const p = paired(Array.from({ length: 32 }, () => 0), alternating(32));
    expect(p.mde / p.se).toBeCloseTo(2.0395 + 0.853, 2);
  });
});
