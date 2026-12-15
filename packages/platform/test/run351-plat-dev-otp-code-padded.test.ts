import { describe, expect, test } from "vitest";
import { devOtpCodeFromEnv } from "../src/otp.ts";

describe("plat-dev-otp-code-padded", () => {
  test("plat-dev-otp-code-padded", () => {
    expect(devOtpCodeFromEnv({ PLATFORM_ENV: "dev", PLATFORM_DEV_OTP_CODE: " 123456 " })).toBe("123456");
    expect(() => devOtpCodeFromEnv({ PLATFORM_ENV: "dev", PLATFORM_DEV_OTP_CODE: "12345" })).toThrow();
  });
});
