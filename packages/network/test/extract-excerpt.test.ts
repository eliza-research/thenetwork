import { describe, expect, test } from "vitest";
import { excerptForUnderstand } from "../src/extract.ts";

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

describe("excerptForUnderstand surrogate boundaries", () => {
  test("an emoji straddling the head cut is dropped whole, not split", () => {
    // maxChars 100: head budget is 61 code units, so the emoji at 60-61 straddles it.
    const out = excerptForUnderstand("a".repeat(60) + "\u{1F600}" + "b".repeat(200), 100);
    expect(out).not.toMatch(LONE_SURROGATE);
    expect(out.length).toBeLessThanOrEqual(100);
    expect(out).toContain("\n...\n");
  });

  test("an emoji straddling the tail cut is dropped whole, not split", () => {
    // maxChars 100: tail budget is 34 code units, so the tail starts mid-emoji.
    const out = excerptForUnderstand("a".repeat(200) + "\u{1F600}" + "b".repeat(33), 100);
    expect(out).not.toMatch(LONE_SURROGATE);
    expect(out.length).toBeLessThanOrEqual(100);
    expect(out.endsWith("b".repeat(33))).toBe(true);
  });

  test("an emoji inside the kept head survives intact", () => {
    const out = excerptForUnderstand("\u{1F600} " + "word ".repeat(100), 100);
    expect(out).not.toMatch(LONE_SURROGATE);
    expect(out.startsWith("\u{1F600}")).toBe(true);
  });
});
