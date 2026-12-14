import { describe, expect, test } from "vitest";
import { otpConfigProblems } from "../src/otp-config.ts";
describe("otpConfigProblems", () => {
  test("a padded or capitalised provider name is the provider it names", () => {
    expect(otpConfigProblems({ OTP_PROVIDER: " Twilio ", TWILIO_ACCOUNT_SID: "x", TWILIO_AUTH_TOKEN: "y", TWILIO_VERIFY_SERVICE_SID: "z" })).toEqual([]);
  });
  test("a whitespace-only credential is missing", () => {
    expect(otpConfigProblems({ OTP_PROVIDER: "twilio", TWILIO_ACCOUNT_SID: " ", TWILIO_AUTH_TOKEN: "y", TWILIO_VERIFY_SERVICE_SID: "z" })).toEqual(["TWILIO_ACCOUNT_SID"]);
  });
});
