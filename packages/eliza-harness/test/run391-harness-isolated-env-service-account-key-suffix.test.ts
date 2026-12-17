import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-service-account-key-suffix", () => {
  test("harness-isolated-env-service-account-key-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", ROBOTLEDGER_SERVICE_ACCOUNT_KEY: "x", AUTOMATONDESK_SERVICE_ACCOUNT_KEY: "x", WORKERARCHIVE_SERVICE_ACCOUNT_KEY: "x", HELPERCABINET_SERVICE_ACCOUNT_KEY: "x", ATTENDANTVAULT_SERVICE_ACCOUNT_KEY: "x" }); expect(env.ROBOTLEDGER_SERVICE_ACCOUNT_KEY).toBeUndefined(); expect(env.AUTOMATONDESK_SERVICE_ACCOUNT_KEY).toBeUndefined(); expect(env.WORKERARCHIVE_SERVICE_ACCOUNT_KEY).toBeUndefined(); expect(env.HELPERCABINET_SERVICE_ACCOUNT_KEY).toBeUndefined(); expect(env.ATTENDANTVAULT_SERVICE_ACCOUNT_KEY).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_SERVICE_ACCOUNT_KEY: "x" }).NEW_VENDOR_SERVICE_ACCOUNT_KEY).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_SERVICE_ACCOUNT_KEYARY: "x" }).NEW_VENDOR_SERVICE_ACCOUNT_KEYARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", SERVICE_ACCOUNT_KEY: "x" }).SERVICE_ACCOUNT_KEY).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_service_account_key: "x" }).vendor_service_account_key).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYSERVICE_ACCOUNT_KEY: "x" }).MYSERVICE_ACCOUNT_KEY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", SERVICE_ACCOUNT_KEYS: "x" }).SERVICE_ACCOUNT_KEYS).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", SERVICE_ACCOUNT_KEY_OLD: "x" }).SERVICE_ACCOUNT_KEY_OLD).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", SERVICE_ACCOUNT_KEY_PREV: "x" }).SERVICE_ACCOUNT_KEY_PREV).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", SERVICE_VENDOR_ACCOUNT_KEY: "x" }).SERVICE_VENDOR_ACCOUNT_KEY).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", SERVICE_ACCOUNT_KEY_FILE: "x" }).SERVICE_ACCOUNT_KEY_FILE).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", SERVICE_ACCOUNT_KEY_NEW: "x" }).SERVICE_ACCOUNT_KEY_NEW).toBeUndefined();
    expect(isolatedEnv({ PATH: "/usr/bin", SERVICE_ACCOUNT_KEY_CURRENT: "x" }).SERVICE_ACCOUNT_KEY_CURRENT).toBeUndefined();
    expect(isolatedEnv({ PATH: "/usr/bin", SERVICE_ACCOUNT_KEY_PRIMARY: "x" }).SERVICE_ACCOUNT_KEY_PRIMARY).toBeUndefined();
    expect(isolatedEnv({ PATH: "/usr/bin", SERVICE_ACCOUNT_KEY_ACTIVE: "x" }).SERVICE_ACCOUNT_KEY_ACTIVE).toBeUndefined();
  });
});
