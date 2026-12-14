import { describe, expect, test } from "vitest";
import { OTP_LIMITS } from "../src/otp.ts";

describe("platform-otp-limits-frozen", () => {
  test("platform-otp-limits-frozen", () => {
    expect(() => { (OTP_LIMITS as { maxAttempts: number }).maxAttempts = 999; }).toThrow(); expect(OTP_LIMITS.maxAttempts).toBeLessThan(999);
  });
});
