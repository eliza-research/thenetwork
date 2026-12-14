import { describe, expect, test } from "vitest";
import { knotCalibrator } from "../src/attention.ts";

describe("engine-knot-calibrator-prototype-category", () => {
  test("engine-knot-calibrator-prototype-category", () => {
    expect(knotCalibrator([[0, 0.1], [1, 0.9]], {}) (0.5, "constructor" as never)).toBe(0.5);
    expect(knotCalibrator([[0, 0.1], [1, 0.9]], { social: [[0, 0], [1, 1]] } as never)(0.5, "social" as never)).toBe(0.5);
  });
});
