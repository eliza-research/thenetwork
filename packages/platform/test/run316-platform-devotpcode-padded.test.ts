import { describe, expect, test } from "vitest";
import { devOtpCodeFromEnv, TwilioVerifyProvider } from "../src/otp.ts";

describe("platform-devotpcode-padded", () => {
  test("platform-devotpcode-padded", () => {
    expect(devOtpCodeFromEnv({ PLATFORM_ENV: "dev", PLATFORM_DEV_OTP_CODE: " 123456 " } as never)).toBe("123456");
    expect(devOtpCodeFromEnv({ PLATFORM_ENV: "dev", PLATFORM_DEV_OTP_CODE: "   " } as never)).toBeUndefined();
  });
});
