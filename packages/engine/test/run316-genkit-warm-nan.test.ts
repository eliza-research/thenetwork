import { describe, expect, test } from "vitest";
import { warmPathValue } from "../src/genkit.ts";

describe("genkit-warm-nan", () => {
  test("genkit-warm-nan", () => {
    expect(warmPathValue(Number.NaN)).toBe(0.3);
    expect(warmPathValue(0.5)).toBe(1);
  });
});
