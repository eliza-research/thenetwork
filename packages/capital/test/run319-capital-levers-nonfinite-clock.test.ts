import { describe, expect, test } from "vitest";
import { organizingReach, vouchCapacity } from "../src/levers.ts";

describe("capital-levers-nonfinite-clock", () => {
  test("capital-levers-nonfinite-clock", () => {
    expect(vouchCapacity([], Number.NaN)).toBe(0);
    expect(organizingReach([], Number.NaN).max).toBe(4);
    expect(vouchCapacity([], 1_700_000_000_000)).toBeGreaterThan(0);
  });
});
