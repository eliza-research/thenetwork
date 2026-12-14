import { describe, expect, test } from "vitest";
import { newToken } from "../src/tokens.ts";

describe("notify-newtoken-rand-range", () => {
  test("notify-newtoken-rand-range", () => {
    expect(() => newToken(() => 30)).toThrow(/out of range/); expect(() => newToken(() => -1)).toThrow(/out of range/); expect(() => newToken(() => Number.NaN)).toThrow(/out of range/);
    expect(newToken(() => 0)).toBe("T-222222"); expect(newToken(max => max - 1)).toBe("T-ZZZZZZ");
  });
});
