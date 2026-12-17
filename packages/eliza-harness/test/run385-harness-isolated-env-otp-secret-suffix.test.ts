import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-otp-secret-suffix", () => {
  test("harness-isolated-env-otp-secret-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", TIMEDLOCK_OTP_SECRET: "x", SANDCLOCK_OTP_SECRET: "x", SUNDAIL_OTP_SECRET: "x", PENDULUM_OTP_SECRET: "x", CUCKOOCLOCK_OTP_SECRET: "x" }); expect(env.TIMEDLOCK_OTP_SECRET).toBeUndefined(); expect(env.SANDCLOCK_OTP_SECRET).toBeUndefined(); expect(env.SUNDAIL_OTP_SECRET).toBeUndefined(); expect(env.PENDULUM_OTP_SECRET).toBeUndefined(); expect(env.CUCKOOCLOCK_OTP_SECRET).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_OTP_SECRET: "x" }).NEW_VENDOR_OTP_SECRET).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_OTP_SECRETARY: "x" }).NEW_VENDOR_OTP_SECRETARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", OTP_SECRET: "x" }).OTP_SECRET).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_otp_secret: "x" }).vendor_otp_secret).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYOTP_SECRET: "x" }).MYOTP_SECRET).toBe("x");
  });
});
