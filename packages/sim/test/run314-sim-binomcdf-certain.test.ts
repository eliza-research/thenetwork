import { describe, expect, test } from "vitest";
import { binomCdf } from "../src/apps/peon/audit.ts";

describe("sim-binomcdf-certain", () => {
  test("sim-binomcdf-certain", () => {
    expect(binomCdf(5, 5, 1)).toBe(1);
    expect(binomCdf(4, 5, 1)).toBe(0);
    expect(binomCdf(0, 2, 0.5)).toBe(0.25);
  });
});
