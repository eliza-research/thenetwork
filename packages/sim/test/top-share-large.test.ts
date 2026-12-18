import { describe, expect, test } from "vitest";
import { topShare } from "../src/stats.ts";

describe("topShare", () => {
  test("identical large finite values share by count, not 0", () => {
    expect(topShare([1e308, 1e308], 0.5)).toBe(0.5);
    expect(topShare([1e308, 1e308, 1e308, 1e308], 0.25)).toBe(0.25);
  });

  test("ordinary shares and a non-positive fraction", () => {
    expect(topShare([30, 10], 0.5)).toBe(0.75);
    expect(topShare([30, 10], 0)).toBe(0);
    expect(topShare([30, 10], -1)).toBe(0);
    expect(topShare([], 0.5)).toBe(0);
  });
});
