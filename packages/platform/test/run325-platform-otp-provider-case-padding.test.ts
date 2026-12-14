import { describe, expect, test } from "vitest";
import { otpConfigProblems } from "../src/otp-config.ts";

describe("platform-otp-provider-case-padding", () => {
  test("platform-otp-provider-case-padding", () => {
    const env = { OTP_PROVIDER: " Twilio ", TWILIO_ACCOUNT_SID: "a", TWILIO_AUTH_TOKEN: "b", TWILIO_VERIFY_SERVICE_SID: "c" } as never; expect(otpConfigProblems(env)).toEqual([]);
    expect(otpConfigProblems({ OTP_PROVIDER: "carrier-pigeon" } as never)).toEqual(["OTP_PROVIDER=twilio or blooio"]);
  });
});
