import { describe, expect, test } from "vitest";
import { topShare } from "../src/stats.ts";

describe("sim-topshare-negative-values", () => {
  test("sim-topshare-negative-values", () => {
    expect(topShare([100, -10], 0.5)).toBe(1);
    expect(topShare([3, 1], 0.5)).toBe(0.75);
    expect(topShare([-5], 0.5)).toBe(0);
  });
});
