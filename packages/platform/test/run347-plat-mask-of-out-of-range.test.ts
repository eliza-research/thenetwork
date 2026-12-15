import { describe, expect, test } from "vitest";
import { maskOf, numbersOf } from "../src/photo-relay.ts";

describe("plat-mask-of-out-of-range", () => {
  test("plat-mask-of-out-of-range", () => {
    expect(maskOf([33])).toBe(0);
    expect(maskOf([0])).toBe(0);
    expect(maskOf([1, 3])).toBe(0b101);
    expect(numbersOf(maskOf([2, 34]), 4)).toEqual([2]);
  });
});
