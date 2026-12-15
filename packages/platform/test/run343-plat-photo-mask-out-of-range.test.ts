import { describe, expect, test } from "vitest";
import { maskOf, numbersOf } from "../src/photo-relay.ts";

describe("plat-photo-mask-out-of-range", () => {
  test("plat-photo-mask-out-of-range", () => {
    expect(maskOf([33, 0, 1])).toBe(1);
    expect(maskOf([2, 3])).toBe(6);
    expect(numbersOf(maskOf([1, 3]), 33)).toEqual([1, 3]);
    expect(numbersOf(6, 3)).toEqual([2, 3]);
  });
});
