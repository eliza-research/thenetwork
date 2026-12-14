import { describe, expect, test } from "vitest";
import { minimumObservedRatio } from "../src/apps/gates.ts";

describe("sim-gates-huge-ratios", () => {
  test("sim-gates-huge-ratios", () => {
    const ratios = Array.from({ length: 300000 }, (_, i) => (i === 123456 ? 0.25 : 1));
    expect(minimumObservedRatio(ratios)).toBe(0.25);
    expect(minimumObservedRatio([])).toBeNaN();
    expect(minimumObservedRatio([2, Number.NaN, 0.5])).toBe(0.5);
  });
});
