import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-master-password-suffix", () => {
  test("harness-isolated-env-master-password-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", KEYSTONEARCH_MASTER_PASSWORD: "x", ANVILCROWN_MASTER_PASSWORD: "x", FORGEKEEPER_MASTER_PASSWORD: "x", HAMMERLEDGER_MASTER_PASSWORD: "x", TONGSARCHIVE_MASTER_PASSWORD: "x" }); expect(env.KEYSTONEARCH_MASTER_PASSWORD).toBeUndefined(); expect(env.ANVILCROWN_MASTER_PASSWORD).toBeUndefined(); expect(env.FORGEKEEPER_MASTER_PASSWORD).toBeUndefined(); expect(env.HAMMERLEDGER_MASTER_PASSWORD).toBeUndefined(); expect(env.TONGSARCHIVE_MASTER_PASSWORD).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_MASTER_PASSWORD: "x" }).NEW_VENDOR_MASTER_PASSWORD).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_MASTER_PASSWORDARY: "x" }).NEW_VENDOR_MASTER_PASSWORDARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", MASTER_PASSWORD: "x" }).MASTER_PASSWORD).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_master_password: "x" }).vendor_master_password).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYMASTER_PASSWORD: "x" }).MYMASTER_PASSWORD).toBe("x");
  });
});
