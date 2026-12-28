import { describe, expect, test } from "vitest";
import { binomCdf } from "../src/apps/career/audit.ts";

describe("binomCdf at the boundaries", () => {
  test("p = 1 puts all mass at n, so the CDF reaches 1 at k >= n", () => {
    expect(binomCdf(5, 5, 1)).toBe(1);
    expect(binomCdf(6, 5, 1)).toBe(1);
    expect(binomCdf(4, 5, 1)).toBe(0);
  });

  test("k >= n is 1 and k < 0 is 0 for ordinary p, interior values unchanged", () => {
    expect(binomCdf(5, 5, 0.5)).toBe(1);
    expect(binomCdf(-1, 5, 0.5)).toBe(0);
    expect(binomCdf(2, 5, 0.5)).toBeCloseTo(0.5);
    expect(binomCdf(0, 5, 0.5)).toBeCloseTo(0.03125);
  });
});
