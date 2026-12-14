import { describe, expect, test } from "vitest";
import { sigmoid } from "../src/stats.ts";

describe("sim-sigmoid-nan", () => {
  test("sim-sigmoid-nan", () => {
    expect(sigmoid(Number.NaN)).toBe(0.5);
    expect(sigmoid(0)).toBe(0.5); expect(sigmoid(Number.POSITIVE_INFINITY)).toBe(1); expect(sigmoid(Number.NEGATIVE_INFINITY)).toBe(0);
  });
});
