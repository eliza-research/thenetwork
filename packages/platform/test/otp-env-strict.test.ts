import { describe, expect, test } from "vitest";
import { otpConfigProblems } from "../src/otp-config.ts";
describe("otp config strictness", () => {
  test("whitespace secrets are missing and padded provider matches", () => {
    expect(otpConfigProblems({ OTP_PROVIDER: " twilio ", TWILIO_ACCOUNT_SID: "AC1", TWILIO_AUTH_TOKEN: " ", TWILIO_VERIFY_SERVICE_SID: "VA1" })).toEqual(["TWILIO_AUTH_TOKEN"]);
    expect(otpConfigProblems({ OTP_PROVIDER: "Twilio", TWILIO_ACCOUNT_SID: "AC1", TWILIO_AUTH_TOKEN: "tok", TWILIO_VERIFY_SERVICE_SID: "VA1" })).toEqual([]);
  });
});
