import { describe, expect, test } from "vitest";
import { maskOf, numbersOf } from "../src/photo-relay.ts";

describe("photo number masks", () => {
  test("photo 33 does not alias photo 1", () => {
    expect(maskOf([33])).not.toBe(maskOf([1]));
    expect(numbersOf(maskOf([1, 33]), 33)).toEqual([1, 33]);
  });
  test("zero, negative, fractional, and NaN numbers set no bits", () => {
    expect(maskOf([0, -2, 1.5, NaN])).toBe(0);
  });
  test("ordinary masks round-trip and bad counts are empty", () => {
    expect(numbersOf(maskOf([1, 3, 5]), 6)).toEqual([1, 3, 5]);
    expect(numbersOf(maskOf([1]), NaN)).toEqual([]);
    expect(numbersOf(NaN, 3)).toEqual([]);
  });
});
