import { describe, expect, test } from "vitest";
import { newToken, TOKEN_PATTERN } from "../src/tokens.ts";

describe("newToken", () => {
  test("the ends of the alphabet still spell a token", () => {
    expect(newToken(() => 0)).toBe("T-222222");
    expect(newToken((max) => max - 1)).toBe("T-ZZZZZZ");
    expect(TOKEN_PATTERN.test(newToken())).toBe(true);
  });

  test("an out-of-range random source is refused instead of spelling undefined", () => {
    expect(() => newToken((max) => max)).toThrow(RangeError);
    expect(() => newToken(() => -1)).toThrow(RangeError);
    expect(() => newToken(() => 1.5)).toThrow(RangeError);
    expect(() => newToken(() => Number.NaN)).toThrow(RangeError);
  });
});
