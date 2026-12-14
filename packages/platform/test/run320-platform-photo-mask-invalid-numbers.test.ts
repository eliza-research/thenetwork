import { describe, expect, test } from "vitest";
import { maskOf, numbersOf } from "../src/photo-relay.ts";

describe("platform-photo-mask-invalid-numbers", () => {
  test("platform-photo-mask-invalid-numbers", () => {
    expect(maskOf([0])).toBe(0);
    expect(maskOf([-1, 2.5, 1])).toBe(1);
    expect(maskOf([1, 3])).toBe(5);
    expect(numbersOf(5, 3)).toEqual([1, 3]);
    expect(numbersOf(5, NaN)).toEqual([]);
  });
});
