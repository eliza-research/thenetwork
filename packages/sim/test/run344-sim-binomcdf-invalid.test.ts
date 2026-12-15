import { describe, expect, test } from "vitest";
import { binomCdf } from "../src/apps/peon/audit.ts";

describe("sim-binomcdf-invalid", () => {
  test("sim-binomcdf-invalid", () => {
    { expect(binomCdf(0, 4, 2)).toBeNaN(); expect(binomCdf(0, 4, -0.5)).toBeNaN(); expect(binomCdf(1.5, 4, 0.5)).toBeNaN(); expect(binomCdf(0, -1, 0.5)).toBeNaN(); }
    { expect(binomCdf(0, 4, 0.5)).toBeCloseTo(0.0625); expect(binomCdf(4, 4, 0.5)).toBe(1); expect(binomCdf(-1, 4, 0.5)).toBe(0); }
  });
});
