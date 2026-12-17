import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-cron-secret-suffix", () => {
  test("harness-isolated-env-cron-secret-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", SCHEDULEVAULT_CRON_SECRET: "x", TIMERARCHIVE_CRON_SECRET: "x", NIGHTLYLEDGER_CRON_SECRET: "x", INTERVALDESK_CRON_SECRET: "x", CRONTABCABINET_CRON_SECRET: "x" }); expect(env.SCHEDULEVAULT_CRON_SECRET).toBeUndefined(); expect(env.TIMERARCHIVE_CRON_SECRET).toBeUndefined(); expect(env.NIGHTLYLEDGER_CRON_SECRET).toBeUndefined(); expect(env.INTERVALDESK_CRON_SECRET).toBeUndefined(); expect(env.CRONTABCABINET_CRON_SECRET).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_CRON_SECRET: "x" }).NEW_VENDOR_CRON_SECRET).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_CRON_SECRETARY: "x" }).NEW_VENDOR_CRON_SECRETARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", CRON_SECRET: "x" }).CRON_SECRET).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_cron_secret: "x" }).vendor_cron_secret).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYCRON_SECRET: "x" }).MYCRON_SECRET).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", CRON_SECRETS: "x" }).CRON_SECRETS).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", CRON_SECRET_OLD: "x" }).CRON_SECRET_OLD).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", CRON_SECRET_PREV: "x" }).CRON_SECRET_PREV).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", CRON_SECRET_NEW: "x" }).CRON_SECRET_NEW).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", CRON_SECRET_CURRENT: "x" }).CRON_SECRET_CURRENT).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", CRON_SECRET_PRIMARY: "x" }).CRON_SECRET_PRIMARY).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", CRON_SECRET_ACTIVE: "x" }).CRON_SECRET_ACTIVE).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", CRON_VENDOR_SECRET: "x" }).CRON_VENDOR_SECRET).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", CRON_SECRET_FILE: "x" }).CRON_SECRET_FILE).toBe("x");
  });
});
