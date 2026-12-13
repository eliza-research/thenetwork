import { describe, expect, test } from "vitest";
import { otpConfigProblems } from "../src/otp-config.ts";

describe("otp config spelling", () => {
  test("provider padding and case canonicalise, blank secrets count as missing", () => {
    expect(otpConfigProblems({ OTP_PROVIDER: " Twilio ", TWILIO_ACCOUNT_SID: "sid", TWILIO_AUTH_TOKEN: "  ", TWILIO_VERIFY_SERVICE_SID: "svc" } as never))
      .toEqual(["TWILIO_AUTH_TOKEN"]);
    expect(otpConfigProblems({ OTP_PROVIDER: "BLOOIO", BLOOIO_API_KEY: " ", BLOOIO_FROM: "+12125550100" } as never))
      .toEqual(["BLOOIO_API_KEY"]);
    expect(otpConfigProblems({ OTP_PROVIDER: "other" } as never)).toEqual(["OTP_PROVIDER=twilio or blooio"]);
  });
});
