import { describe, expect, test } from "vitest";
import { binomCdf } from "../src/apps/peon/audit.ts";

describe("sim-binomcdf-fractional-n", () => {
  test("sim-binomcdf-fractional-n", () => {
    expect(binomCdf(2, 4.5, 0.5)).toBeCloseTo(binomCdf(2, 4, 0.5), 12); expect(binomCdf(9, 4, 0.5)).toBe(1); expect(binomCdf(-1, 4, 0.5)).toBe(0);
    expect(binomCdf(0, 4, 0.5)).toBeCloseTo(0.0625, 12); expect(binomCdf(4, 4, 0.5)).toBe(1);
  });
});
