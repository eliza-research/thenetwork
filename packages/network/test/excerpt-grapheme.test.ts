import { describe, expect, test } from "vitest";
import { excerptForUnderstand } from "../src/extract.ts";

describe("excerptForUnderstand grapheme boundaries", () => {
  test("a ZWJ sequence straddling the head cut is dropped whole", () => {
    // maxChars 100: head budget is 61 code units; the family glyph starts at 59.
    const out = excerptForUnderstand("a".repeat(59) + "\u{1F468}\u200D\u{1F469}" + "b".repeat(200), 100);
    expect(out).not.toContain("\u{1F468}");
    expect(out.length).toBeLessThanOrEqual(100);
  });

  test("a flag straddling the head cut leaves no lone regional indicator", () => {
    const out = excerptForUnderstand("a".repeat(58) + "\u{1F1FA}\u{1F1F8}" + "b".repeat(200), 100);
    expect(out).not.toMatch(/[\u{1F1E6}-\u{1F1FF}]/u);
  });

  test("the tail never starts with a combining mark", () => {
    // Tail budget is 34 code units: combining acute + 33 b's would start the tail.
    const out = excerptForUnderstand("a".repeat(200) + "e\u0301" + "b".repeat(33), 100);
    expect(out).not.toContain("\u0301");
    expect(out.endsWith("b".repeat(33))).toBe(true);
  });

  test("plain text excerpts are unchanged in shape", () => {
    const out = excerptForUnderstand("word ".repeat(100), 100);
    expect(out).toContain("\n...\n");
    expect(out.length).toBeLessThanOrEqual(100);
  });
});
