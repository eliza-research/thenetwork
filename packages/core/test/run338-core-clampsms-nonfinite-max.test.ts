import { describe, expect, test } from "vitest";
import { clampSms, SMS_MAX_CHARS } from "../src/smsCopy.ts";

describe("core-clampsms-nonfinite-max", () => {
  test("core-clampsms-nonfinite-max", () => {
    expect(clampSms("x".repeat(500), undefined, Number.NaN).length).toBeLessThanOrEqual(SMS_MAX_CHARS); expect(clampSms("x".repeat(500), undefined, Number.POSITIVE_INFINITY).length).toBeLessThanOrEqual(SMS_MAX_CHARS);
    expect(clampSms("hello", undefined, 10)).toBe("hello"); expect(clampSms("x".repeat(50), undefined, 10).length).toBeLessThanOrEqual(10);
  });
});
