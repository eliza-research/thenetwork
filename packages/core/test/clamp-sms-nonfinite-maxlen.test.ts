import { describe, expect, test } from "vitest";
import { clampSms, SMS_MAX_CHARS } from "../src/smsCopy.ts";

describe("clampSms non-finite maxLen", () => {
  test("NaN, Infinity and tiny limits fall back to the SMS limit", () => {
    const long = "x".repeat(400);
    expect(clampSms(long, undefined, NaN).length).toBeLessThanOrEqual(SMS_MAX_CHARS);
    expect(clampSms(long, undefined, Infinity).length).toBeLessThanOrEqual(SMS_MAX_CHARS);
    expect(clampSms("hello world", undefined, -5)).toBe("hello world");
  });
  test("a sane limit still clamps exactly as before", () => {
    expect(clampSms("x".repeat(400), undefined, 20)).toBe(`${"x".repeat(17)}...`);
    expect(clampSms("short", undefined, 20)).toBe("short");
  });
});
