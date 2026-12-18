import { describe, expect, it } from "vitest";
import { median, medianOrNull } from "../src/stats.ts";

describe("median of huge finite values", () => {
  it("does not overflow when both middle values are huge", () => {
    expect(medianOrNull([1e308, 1e308])).toBe(1e308);
    expect(median([-1e308, 1e308])).toBe(0);
    expect(median([1, 3])).toBe(2);
    expect(median([5, 1, 3])).toBe(3);
  });
});
