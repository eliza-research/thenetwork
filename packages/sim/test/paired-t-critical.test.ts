import { describe, expect, test } from "vitest";
import { meanInterval, paired } from "../src/paired.ts";

// Diffs alternating +1/-1: mean 0, sd sqrt(n/(n-1)), se 1/sqrt(n-1), so the
// 95% CI half-width divided by se is exactly the t critical value used.
const alternating = (n: number) => ({
  a: Array.from({ length: n }, () => 0),
  b: Array.from({ length: n }, (_, i) => (i % 2 ? -1 : 1)),
});
const impliedT = (n: number) => {
  const { a, b } = alternating(n);
  const p = paired(a, b);
  return (p.hi - p.diff) / p.se;
};

describe("paired t critical values past the table", () => {
  test("df 31 keeps the t quantile instead of dropping to z", () => {
    // t(0.975, 31) = 2.0395; the normal fallback read 1.96, understating the CI.
    expect(impliedT(32)).toBeCloseTo(2.0395, 3);
    expect(impliedT(40)).toBeCloseTo(2.0227, 3);
    expect(impliedT(120)).toBeCloseTo(1.9801, 3);
  });

  test("the critical value falls smoothly from the table, never below z", () => {
    expect(impliedT(31)).toBeCloseTo(2.042, 3);
    expect(impliedT(32)).toBeLessThan(impliedT(31));
    expect(impliedT(60)).toBeLessThan(impliedT(32));
    expect(impliedT(60)).toBeGreaterThan(1.96);
  });

  test("meanInterval uses the same critical value", () => {
    const xs = alternating(32).b;
    expect(meanInterval(xs)).toContain("95% CI -0.37 to 0.37");
  });
});
