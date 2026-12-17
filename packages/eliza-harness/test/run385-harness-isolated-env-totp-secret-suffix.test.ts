import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-totp-secret-suffix", () => {
  test("harness-isolated-env-totp-secret-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", HOURHAND_TOTP_SECRET: "x", MINUTEHAND_TOTP_SECRET: "x", SECONDSTICK_TOTP_SECRET: "x", ALARMBELL_TOTP_SECRET: "x", WINDINGKEY_TOTP_SECRET: "x" }); expect(env.HOURHAND_TOTP_SECRET).toBeUndefined(); expect(env.MINUTEHAND_TOTP_SECRET).toBeUndefined(); expect(env.SECONDSTICK_TOTP_SECRET).toBeUndefined(); expect(env.ALARMBELL_TOTP_SECRET).toBeUndefined(); expect(env.WINDINGKEY_TOTP_SECRET).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_TOTP_SECRET: "x" }).NEW_VENDOR_TOTP_SECRET).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_TOTP_SECRETARY: "x" }).NEW_VENDOR_TOTP_SECRETARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", TOTP_SECRET: "x" }).TOTP_SECRET).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_totp_secret: "x" }).vendor_totp_secret).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYTOTP_SECRET: "x" }).MYTOTP_SECRET).toBe("x");
  });
});
