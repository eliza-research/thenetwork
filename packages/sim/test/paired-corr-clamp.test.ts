import { describe, expect, test } from "vitest";
import { paired } from "../src/paired.ts";

describe("paired correlation bounds", () => {
  test("identical series correlate at exactly one, not a rounding step above", () => {
    const xs = [0.3, 0.7, 1.1, 2.9];
    expect(paired(xs, xs).corr).toBe(1);
  });
  test("opposite series stay at or above minus one", () => {
    const xs = [0.3, 0.7, 1.1, 2.9];
    const corr = paired(xs, [...xs].reverse()).corr;
    expect(corr).toBeGreaterThanOrEqual(-1);
    expect(corr).toBeLessThan(0);
  });
});
