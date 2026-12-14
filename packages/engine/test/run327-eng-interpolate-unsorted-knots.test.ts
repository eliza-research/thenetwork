import { describe, expect, test } from "vitest";
import { interpolate } from "../src/attention.ts";

describe("eng-interpolate-unsorted-knots", () => {
  test("eng-interpolate-unsorted-knots", () => {
    expect(interpolate([[1, 10], [0, 0]], 0.5)).toBe(5); expect(interpolate([[0, 0], [Number.NaN, 99], [1, 10]], 0.5)).toBe(5);
    expect(interpolate([[0, 0], [1, 10]], 0.5)).toBe(5);
  });
});
