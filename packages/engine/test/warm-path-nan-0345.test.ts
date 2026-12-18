import { describe, expect, test } from "vitest";
import { warmPathValue } from "../src/genkit.ts";

describe("warmPathValue", () => {
  test("a NaN tie strength reads as no warm path, not NaN", () => {
    expect(warmPathValue(Number.NaN)).toBe(0.3);
  });

  test("real strengths keep the inverted U", () => {
    expect(warmPathValue(0)).toBe(0.3);
    expect(warmPathValue(0.5)).toBe(1);
    expect(warmPathValue(1)).toBe(0.3);
    expect(warmPathValue(Number.POSITIVE_INFINITY)).toBe(0.3);
    expect(warmPathValue(Number.NEGATIVE_INFINITY)).toBe(0.3);
  });
});
