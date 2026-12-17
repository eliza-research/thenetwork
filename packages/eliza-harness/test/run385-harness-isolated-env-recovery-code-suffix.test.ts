import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-recovery-code-suffix", () => {
  test("harness-isolated-env-recovery-code-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", LIFERING_RECOVERY_CODE: "x", RESCUEBOAT_RECOVERY_CODE: "x", SIGNALFLAG_RECOVERY_CODE: "x", FLAREGUN_RECOVERY_CODE: "x", FIRSTAIDBAG_RECOVERY_CODE: "x" }); expect(env.LIFERING_RECOVERY_CODE).toBeUndefined(); expect(env.RESCUEBOAT_RECOVERY_CODE).toBeUndefined(); expect(env.SIGNALFLAG_RECOVERY_CODE).toBeUndefined(); expect(env.FLAREGUN_RECOVERY_CODE).toBeUndefined(); expect(env.FIRSTAIDBAG_RECOVERY_CODE).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_RECOVERY_CODE: "x" }).NEW_VENDOR_RECOVERY_CODE).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_RECOVERY_CODEARY: "x" }).NEW_VENDOR_RECOVERY_CODEARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", RECOVERY_CODE: "x" }).RECOVERY_CODE).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_recovery_code: "x" }).vendor_recovery_code).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYRECOVERY_CODE: "x" }).MYRECOVERY_CODE).toBe("x");
  });
});
