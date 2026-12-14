import { describe, expect, test } from "vitest";
import { minimumObservedRatio } from "../src/apps/gates.ts";

describe("sim-gates-minimum-ratio-spread", () => {
  test("sim-gates-minimum-ratio-spread", () => {
    expect(minimumObservedRatio(Array.from({ length: 300_000 }, (_, i) => i + 1))).toBe(1);
    expect(minimumObservedRatio([0.5, Number.NaN, 0.25])).toBe(0.25); expect(minimumObservedRatio([])).toBeNaN();
  });
});
