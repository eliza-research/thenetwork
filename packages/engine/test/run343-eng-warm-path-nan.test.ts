import { describe, expect, test } from "vitest";
import { warmPathValue } from "../src/genkit.ts";

describe("eng-warm-path-nan", () => {
  test("eng-warm-path-nan", () => {
    expect(warmPathValue(Number.NaN)).toBeCloseTo(0.3, 12);
    expect(warmPathValue(0.5)).toBeCloseTo(1, 12);
    expect(warmPathValue(2)).toBeCloseTo(0.3, 12);
    expect(warmPathValue(Infinity)).toBeCloseTo(0.3, 12);
    expect(warmPathValue(-Infinity)).toBeCloseTo(0.3, 12);
    expect(warmPathValue(1)).toBeCloseTo(0.3, 12);
  });
});
