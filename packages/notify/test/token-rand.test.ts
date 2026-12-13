import { describe, expect, test } from "vitest";
import { findToken, newToken } from "../src/tokens.ts";
describe("newToken random source", () => {
  test("out-of-range draws throw and valid draws round-trip", () => {
    expect(() => newToken(() => 99)).toThrow(RangeError);
    expect(() => newToken(() => 1.5)).toThrow(RangeError);
    expect(() => newToken(() => -1)).toThrow(RangeError);
    const token = newToken(() => 0);
    expect(token).toBe("T-222222");
    expect(findToken(`update ${token} please`)).toBe(token);
  });
});
