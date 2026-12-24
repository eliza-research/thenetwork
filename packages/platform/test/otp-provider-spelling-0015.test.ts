import { describe, expect, test } from "vitest";
import { otpConfigProblems, otpProviderName } from "../src/otp-config.ts";

describe("OTP_PROVIDER spelling", () => {
  test("padding and case read as the provider named, blank reads as unset", () => {
    expect(otpProviderName({ OTP_PROVIDER: " Twilio " })).toBe("twilio");
    expect(otpProviderName({ OTP_PROVIDER: "BLOOIO" })).toBe("blooio");
    expect(otpProviderName({ OTP_PROVIDER: "   " })).toBeUndefined();
    expect(otpConfigProblems({
      OTP_PROVIDER: " Twilio ",
      TWILIO_ACCOUNT_SID: "sid", TWILIO_AUTH_TOKEN: "token", TWILIO_VERIFY_SERVICE_SID: "svc",
    })).toEqual([]);
  });
});
