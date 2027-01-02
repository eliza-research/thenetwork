import { describe, expect, test } from "vitest";
import { cosine } from "../src/embed.ts";

describe("cosine scale invariance", () => {
  test("identical huge finite vectors have cosine 1, not 0", () => {
    expect(cosine([1e200, 1e200], [1e200, 1e200])).toBeCloseTo(1);
    expect(cosine([1e200, 0], [0, 1e200])).toBe(0);
  });
  test("identical tiny finite vectors have cosine 1, not 0", () => {
    expect(cosine([1e-200, 0], [1e-200, 0])).toBeCloseTo(1);
  });
  test("ordinary and non-finite behavior is unchanged", () => {
    expect(cosine([3, 4], [4, 3])).toBeCloseTo(24 / 25);
    expect(cosine([Number.NaN, 1], [1, 1])).toBe(0);
    expect(cosine([0, 0], [1, 1])).toBe(0);
  });
});
