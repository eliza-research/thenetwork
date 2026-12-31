import { describe, expect, test } from "vitest";
import { cosine } from "../src/embed.ts";

describe("cosine shape and scale", () => {
  test("vectors of different dimensions have no cosine, not the shorter one's", () => {
    expect(cosine([1, 100], [1])).toBe(0);
    expect(cosine([1], [1, 100])).toBe(0);
    expect(cosine([], [])).toBe(0);
  });

  test("identical huge finite vectors still have cosine 1", () => {
    expect(cosine([1e308, 1e308], [1e308, 1e308])).toBeCloseTo(1);
    expect(cosine([1e308], [-1e308])).toBeCloseTo(-1);
    expect(cosine([3, 4], [4, 3])).toBeCloseTo(24 / 25);
  });
});
