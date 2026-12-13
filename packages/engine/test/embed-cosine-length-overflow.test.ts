import { expect, test } from "vitest";
import { cosine } from "../src/embed.ts";

test("cosine counts components past the shorter vector in its norm", () => {
  expect(cosine([1, 100], [1])).toBeCloseTo(1 / Math.sqrt(10001), 12);
  expect(cosine([1], [1, 100])).toBeCloseTo(1 / Math.sqrt(10001), 12);
  expect(cosine([3, 4], [3, 4, 0])).toBeCloseTo(1, 12);
});

test("cosine of large finite vectors does not overflow to NaN", () => {
  expect(cosine([1e308, 1e308], [1e308, 0])).toBeCloseTo(Math.SQRT1_2, 12);
  expect(cosine([1e308], [-1e308])).toBeCloseTo(-1, 12);
});

test("cosine keeps ordinary and zero-vector behavior", () => {
  expect(cosine([1, 0], [0, 1])).toBe(0);
  expect(cosine([0, 0], [1, 2])).toBe(0);
  expect(cosine([3, 4], [4, 3])).toBeCloseTo(24 / 25, 12);
});
