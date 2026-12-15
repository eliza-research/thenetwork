import { describe, expect, test } from "vitest";
import { interpolate } from "../src/attention.ts";

describe("eng-interpolate-corrupt-knots", () => {
  test("eng-interpolate-corrupt-knots", () => {
    expect(interpolate([[0, 0], [1, Number.NaN], [2, 1]], 1)).toBe(0.5);
    expect(interpolate([[0, 0], [2, 1]], 1)).toBe(0.5);
    expect(interpolate([[0, 0.25]], 5)).toBe(0.25);
  });
});
