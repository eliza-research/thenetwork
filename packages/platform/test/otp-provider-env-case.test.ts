import { describe, expect, test } from "vitest";
import { otpProviderFromEnv } from "../src/otp.ts";

const twilio = {
  TWILIO_ACCOUNT_SID: "AC-test",
  TWILIO_AUTH_TOKEN: "test-token",
  TWILIO_VERIFY_SERVICE_SID: "VA-test",
};

describe("otpProviderFromEnv provider spelling", () => {
  test("case, padding and hyphen spellings select the named provider", () => {
    expect(otpProviderFromEnv({ ...twilio, OTP_PROVIDER: "Twilio" } as never).name).toBe("twilio_verify");
    expect(otpProviderFromEnv({ ...twilio, OTP_PROVIDER: " twilio " } as never).name).toBe("twilio_verify");
    expect(otpProviderFromEnv({ PLATFORM_ENV: "dev", OTP_PROVIDER: "DEV_CONSOLE" } as never).name).toBe("dev_console");
    expect(otpProviderFromEnv({ PLATFORM_ENV: "dev", OTP_PROVIDER: "dev-console" } as never).name).toBe("dev_console");
  });

  test("unknown providers and the fixed-code combination stay refused", () => {
    expect(() => otpProviderFromEnv({ OTP_PROVIDER: "carrier-pigeon" } as never)).toThrow("Unknown OTP_PROVIDER");
    expect(() => otpProviderFromEnv({ PLATFORM_ENV: "dev", OTP_PROVIDER: "Twilio", PLATFORM_DEV_OTP_CODE: "246810" } as never)).toThrow(/cannot be combined/);
    expect(otpProviderFromEnv({ ...twilio, OTP_PROVIDER: "twilio" } as never).name).toBe("twilio_verify");
  });
});
