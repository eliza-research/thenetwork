import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-admin-password-suffix", () => {
  test("harness-isolated-env-admin-password-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", CROWNLEDGER_ADMIN_PASSWORD: "x", SCEPTERDESK_ADMIN_PASSWORD: "x", THRONEARCHIVE_ADMIN_PASSWORD: "x", REGALCABINET_ADMIN_PASSWORD: "x", MONARCHVAULT_ADMIN_PASSWORD: "x" }); expect(env.CROWNLEDGER_ADMIN_PASSWORD).toBeUndefined(); expect(env.SCEPTERDESK_ADMIN_PASSWORD).toBeUndefined(); expect(env.THRONEARCHIVE_ADMIN_PASSWORD).toBeUndefined(); expect(env.REGALCABINET_ADMIN_PASSWORD).toBeUndefined(); expect(env.MONARCHVAULT_ADMIN_PASSWORD).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_ADMIN_PASSWORD: "x" }).NEW_VENDOR_ADMIN_PASSWORD).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_ADMIN_PASSWORDARY: "x" }).NEW_VENDOR_ADMIN_PASSWORDARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", ADMIN_PASSWORD: "x" }).ADMIN_PASSWORD).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_admin_password: "x" }).vendor_admin_password).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYADMIN_PASSWORD: "x" }).MYADMIN_PASSWORD).toBe("x");
  });
});
