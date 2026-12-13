import { describe, expect, it } from "vitest";
import { otpConfigProblems } from "../src/otp-config.ts";
describe("otpConfigProblems blanks", () => {
  it("whitespace credentials are missing, provider spelling is loose", () => {
    expect(otpConfigProblems({ OTP_PROVIDER: " Twilio ", TWILIO_ACCOUNT_SID: " ", TWILIO_AUTH_TOKEN: "t", TWILIO_VERIFY_SERVICE_SID: "v" } as never)).toEqual(["TWILIO_ACCOUNT_SID"]);
    expect(otpConfigProblems({ OTP_PROVIDER: "blooio", BLOOIO_API_KEY: " " } as never)).toContain("BLOOIO_API_KEY");
  });
});
