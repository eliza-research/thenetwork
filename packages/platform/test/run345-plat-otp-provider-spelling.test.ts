import { describe, expect, test } from "vitest";
import { otpConfigProblems } from "../src/otp-config.ts";

describe("plat-otp-provider-spelling", () => {
  test("plat-otp-provider-spelling", () => {
    expect(otpConfigProblems({ OTP_PROVIDER: " Twilio ", TWILIO_ACCOUNT_SID: "sid", TWILIO_AUTH_TOKEN: "tok", TWILIO_VERIFY_SERVICE_SID: "svc" })).toEqual([]);
    expect(otpConfigProblems({ OTP_PROVIDER: "carrier-pigeon" })).toEqual(["OTP_PROVIDER=twilio or blooio"]);
  });
});
