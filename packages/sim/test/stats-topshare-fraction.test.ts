import { describe, expect, test } from "vitest";
import { topShare } from "../src/stats.ts";

describe("topShare fraction", () => {
  test("a zero, negative or non-finite fraction has no top share", () => {
    expect(topShare([90, 10], 0)).toBe(0);
    expect(topShare([90, 10], -0.5)).toBe(0);
    expect(topShare([90, 10], Number.NaN)).toBe(0);
    expect(topShare([90, 10], Number.POSITIVE_INFINITY)).toBe(0);
  });

  test("a positive fraction keeps the existing at-least-one behaviour", () => {
    expect(topShare([90, 10], 0.1)).toBe(0.9);
    expect(topShare([90, 10])).toBe(0.9);
    expect(topShare([50, 30, 20], 0.5)).toBe(0.8);
  });
});
