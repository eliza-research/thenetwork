import { describe, expect, test } from "vitest";
import { minimumObservedRatio } from "../src/apps/gates.ts";

describe("sim-minimum-ratio-negative", () => {
  test("sim-minimum-ratio-negative", () => {
    { expect(minimumObservedRatio([-2, 0.5, 0.8])).toBe(0.5); expect(minimumObservedRatio([-1])).toBeNaN(); }
    { expect(minimumObservedRatio([0.5, 0.8])).toBe(0.5); expect(minimumObservedRatio([])).toBeNaN(); }
  });
});
