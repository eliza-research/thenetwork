import { describe, expect, test } from "vitest";
import { binomCdf } from "../src/apps/peon/audit.ts";

describe("sim-binomcdf-invalid-p", () => {
  test("sim-binomcdf-invalid-p", () => {
    expect(binomCdf(0, 10, 2)).toBe(0); expect(binomCdf(0, 10, -1)).toBe(1); expect(binomCdf(0, 10, Number.NaN)).toBe(1);
    expect(binomCdf(10, 10, 1)).toBe(1); expect(binomCdf(0, 10, 0.5)).toBeCloseTo(0.0009765625);
  });
});
