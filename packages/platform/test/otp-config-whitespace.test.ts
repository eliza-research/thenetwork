import { describe, expect, test } from "vitest";
import { otpConfigProblems } from "../src/otp-config.ts";

describe("otpConfigProblems whitespace credentials", () => {
  test("whitespace-only Twilio credentials are missing", () => {
    expect(otpConfigProblems({ OTP_PROVIDER: "twilio", TWILIO_ACCOUNT_SID: " ",
      TWILIO_AUTH_TOKEN: "\t", TWILIO_VERIFY_SERVICE_SID: "svc" }))
      .toEqual(["TWILIO_ACCOUNT_SID", "TWILIO_AUTH_TOKEN"]);
  });
  test("whitespace-only Blooio key is missing", () => {
    expect(otpConfigProblems({ OTP_PROVIDER: "blooio", BLOOIO_API_KEY: "  " })).toContain("BLOOIO_API_KEY");
  });
  test("real Twilio credentials still pass", () => {
    expect(otpConfigProblems({ OTP_PROVIDER: "twilio", TWILIO_ACCOUNT_SID: "sid",
      TWILIO_AUTH_TOKEN: "tok", TWILIO_VERIFY_SERVICE_SID: "svc" })).toEqual([]);
  });
});
