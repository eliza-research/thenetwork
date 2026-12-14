import { describe, expect, test } from "vitest";
import { messageUtility } from "../src/attention.ts";

describe("messageUtility non-finite inputs", () => {
  test("a NaN or infinite value or cost is never sendable utility", () => {
    expect(messageUtility([Number.NaN], 1, 0.25)).toBe(Number.NEGATIVE_INFINITY);
    expect(messageUtility([1, Number.POSITIVE_INFINITY], 1, 0.25)).toBe(Number.NEGATIVE_INFINITY);
    expect(messageUtility([1], Number.NaN, 0.25)).toBe(Number.NEGATIVE_INFINITY);
    expect(messageUtility([1], Number.POSITIVE_INFINITY, 0.25)).toBe(Number.NEGATIVE_INFINITY);
    expect(messageUtility([1], -1, 0.25)).toBe(Number.NEGATIVE_INFINITY);
  });

  test("finite utility is unchanged", () => {
    expect(messageUtility([1, 2], 4, 0.25)).toBe(2);
    expect(messageUtility([], 1, 0.25)).toBe(-0.25);
    expect(messageUtility([1], 1, Number.POSITIVE_INFINITY)).toBe(Number.NEGATIVE_INFINITY);
  });
});
