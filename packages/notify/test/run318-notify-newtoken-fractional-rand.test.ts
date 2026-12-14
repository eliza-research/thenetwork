import { describe, expect, test } from "vitest";
import { newToken } from "../src/tokens.ts";

describe("notify-newtoken-fractional-rand", () => {
  test("notify-newtoken-fractional-rand", () => {
    expect(() => newToken(() => 1.5)).toThrow(/integer/);
    expect(() => newToken(() => Number.NaN)).toThrow(/integer/);
    expect(newToken(() => 0)).toBe("T-222222");
  });
});
