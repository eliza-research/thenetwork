import { describe, expect, it } from "vitest";
import { messageUtility } from "../src/attention.ts";

describe("messageUtility non-finite inputs", () => {
  it("fails closed instead of returning NaN", () => {
    expect(messageUtility([NaN], 1, 1)).toBe(-Infinity);
    expect(messageUtility([1], NaN, 1)).toBe(-Infinity);
    expect(messageUtility([Infinity], 1, 1)).toBe(-Infinity);
    expect(messageUtility([2, 3], 1, 0.5)).toBe(4.5);
  });
});
