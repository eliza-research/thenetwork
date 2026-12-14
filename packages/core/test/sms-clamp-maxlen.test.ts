import { describe, expect, test } from "vitest";
import { SMS_MAX_CHARS, clampSms } from "../src/smsCopy.ts";

describe("clampSms length bound", () => {
  test("never returns more than maxLen, even below the ellipsis length", () => {
    expect(clampSms("hello world", undefined, 2)).toBe("he");
    expect(clampSms("hello world?", undefined, 4)).toBe("hell");
    expect(clampSms("hello world", undefined, 0)).toBe("");
    expect(clampSms("hello world", undefined, -5)).toBe("");
  });

  test("a non-finite or fractional maxLen still bounds the output", () => {
    const long = "word ".repeat(100);
    expect(clampSms(long, undefined, Number.NaN).length).toBeLessThanOrEqual(SMS_MAX_CHARS);
    expect(clampSms(long, undefined, Number.POSITIVE_INFINITY).length).toBeLessThanOrEqual(SMS_MAX_CHARS);
    expect(clampSms("hello world", undefined, 5.9).length).toBeLessThanOrEqual(5);
  });

  test("a blank fallback does not replace the message with an empty string", () => {
    const long = "word ".repeat(100);
    const out = clampSms(long, "   ");
    expect(out.length).toBeGreaterThan(0);
    expect(out.length).toBeLessThanOrEqual(SMS_MAX_CHARS);
  });
});
