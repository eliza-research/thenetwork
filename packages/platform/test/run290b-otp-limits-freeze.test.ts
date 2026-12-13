import { describe, expect, it } from "vitest";
import { OTP_LIMITS } from "../src/otp.ts";
describe("OTP_LIMITS", () => {
  it("is frozen", () => {
    expect(Object.isFrozen(OTP_LIMITS)).toBe(true);
    expect(OTP_LIMITS.perPhonePerHour).toBeGreaterThan(0);
  });
});
