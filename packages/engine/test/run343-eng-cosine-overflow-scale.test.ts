import { describe, expect, test } from "vitest";
import { cosine } from "../src/embed.ts";

describe("eng-cosine-overflow-scale", () => {
  test("eng-cosine-overflow-scale", () => {
    expect(cosine([1e308, 1e308], [1e308, 0])).toBeCloseTo(Math.SQRT1_2, 12);
    expect(cosine([1e-308, 0], [1e-308, 0])).toBeCloseTo(1, 12);
    expect(cosine([1, 0], [0, 1])).toBe(0);
    expect(cosine([Number.NaN], [1])).toBe(0);
    expect(cosine([1e200], [1e-200])).toBeCloseTo(1, 12);
    expect(cosine([1e200, 1e200], [1e-200, 1e-200])).toBeCloseTo(1, 12);
    expect(cosine([1e200, 0], [0, 1e-200])).toBe(0);
  });
});
