import { describe, expect, test } from "vitest";
import { excerptForUnderstand } from "../src/extract.ts";

describe("net-excerpt-maxchars-nan", () => {
  test("net-excerpt-maxchars-nan", () => {
    expect(excerptForUnderstand("hello world", Number.NaN)).toBe("hello world"); expect(excerptForUnderstand("hello world", -5)).toBe("hello world");
    expect(excerptForUnderstand("hello world, this is a longer message", 12).length).toBeLessThanOrEqual(12);
  });
});
