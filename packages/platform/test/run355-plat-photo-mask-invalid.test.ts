import { describe, expect, test } from "vitest";
import { maskOf, numbersOf } from "../src/photo-relay.ts";

describe("plat-photo-mask-invalid", () => {
  test("plat-photo-mask-invalid", () => {
    expect(maskOf([0, 33, 1.5])).toBe(0);
    expect(numbersOf(maskOf([1, 3]), 3)).toEqual([1, 3]);
    expect(maskOf([2])).toBe(2);
  });
});
