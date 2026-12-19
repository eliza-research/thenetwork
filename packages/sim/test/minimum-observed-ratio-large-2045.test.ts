import { describe, expect, test } from "vitest";
import { minimumObservedRatio } from "../src/apps/gates.ts";

describe("minimumObservedRatio over a large run", () => {
  test("a large ratio list still yields its minimum", () => {
    const ratios = Array.from({ length: 200_000 }, () => 0.5);
    ratios[ratios.length - 1] = 0.25;
    expect(minimumObservedRatio(ratios)).toBe(0.25);
  });

  test("non-finite ratios are unmeasured and an empty run is NaN", () => {
    expect(minimumObservedRatio([Number.NaN, Number.POSITIVE_INFINITY, 0.75, 0.5])).toBe(0.5);
    expect(minimumObservedRatio([])).toBeNaN();
    expect(minimumObservedRatio([Number.NaN])).toBeNaN();
  });
});
