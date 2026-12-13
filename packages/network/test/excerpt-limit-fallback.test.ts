import { describe, expect, test } from "vitest";
import { excerptForUnderstand, MAX_UNDERSTAND_CHARS } from "../src/extract.ts";

describe("excerptForUnderstand limit", () => {
  const long = "word ".repeat(400).trim();
  test("a sane limit still bounds the excerpt", () => {
    expect(excerptForUnderstand(long, 100).length).toBeLessThanOrEqual(100);
    expect(excerptForUnderstand("short text", 100)).toBe("short text");
  });
  test("a bad limit falls back to the default instead of emptying the text", () => {
    for (const bad of [Number.NaN, 0, -5, 3]) {
      const out = excerptForUnderstand(long, bad);
      expect(out.length).toBeGreaterThan(0);
      expect(out.length).toBeLessThanOrEqual(MAX_UNDERSTAND_CHARS);
      expect(out.startsWith("word")).toBe(true);
    }
  });
});
