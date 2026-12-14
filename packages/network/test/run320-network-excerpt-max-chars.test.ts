import { describe, expect, test } from "vitest";
import { excerptForUnderstand } from "../src/extract.ts";

describe("network-excerpt-max-chars", () => {
  test("network-excerpt-max-chars", () => {
    expect(excerptForUnderstand("hello world", NaN)).toBe("hello world");
    expect(excerptForUnderstand("hello world", -5)).toBe("hello world");
    expect(excerptForUnderstand("hello world, again and again", 20).length).toBeLessThanOrEqual(20);
  });
});
