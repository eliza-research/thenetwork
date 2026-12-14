import { describe, expect, test } from "vitest";
import { devOtpCodeFromEnv } from "../src/otp.ts";

describe("plat-devotp-real-provider", () => {
  test("plat-devotp-real-provider", () => {
    const dev = { PLATFORM_ENV: "dev", PLATFORM_DEV_OTP_CODE: "123456" };
    expect(() => devOtpCodeFromEnv({ ...dev, OTP_PROVIDER: "twilio" })).toThrow(/real OTP_PROVIDER/);
    expect(devOtpCodeFromEnv(dev)).toBe("123456");
  });
});
