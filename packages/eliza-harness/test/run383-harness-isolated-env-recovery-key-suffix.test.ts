import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-recovery-key-suffix", () => {
  test("harness-isolated-env-recovery-key-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", LIFEBOAT_RECOVERY_KEY: "x", RESCUEROPE_RECOVERY_KEY: "x", FIRSTAIDKIT_RECOVERY_KEY: "x", EMERGENCYFLARE_RECOVERY_KEY: "x", SIGNALMIRROR_RECOVERY_KEY: "x" }); expect(env.LIFEBOAT_RECOVERY_KEY).toBeUndefined(); expect(env.RESCUEROPE_RECOVERY_KEY).toBeUndefined(); expect(env.FIRSTAIDKIT_RECOVERY_KEY).toBeUndefined(); expect(env.EMERGENCYFLARE_RECOVERY_KEY).toBeUndefined(); expect(env.SIGNALMIRROR_RECOVERY_KEY).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_RECOVERY_KEY: "x" }).NEW_VENDOR_RECOVERY_KEY).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_RECOVERY_KEYARY: "x" }).NEW_VENDOR_RECOVERY_KEYARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", RECOVERY_KEY: "x" }).RECOVERY_KEY).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_recovery_key: "x" }).vendor_recovery_key).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYRECOVERY_KEY: "x" }).MYRECOVERY_KEY).toBe("x");
  });
});
