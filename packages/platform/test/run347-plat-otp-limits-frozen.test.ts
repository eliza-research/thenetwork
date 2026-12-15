import { describe, expect, test } from "vitest";
import { OTP_LIMITS } from "../src/otp.ts";

describe("plat-otp-limits-frozen", () => {
  test("plat-otp-limits-frozen", () => {
    expect(Object.isFrozen(OTP_LIMITS)).toBe(true);
    expect(OTP_LIMITS.maxAttempts).toBeGreaterThan(0);
  });
});
