import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-kerberos-password-suffix", () => {
  test("harness-isolated-env-kerberos-password-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", TICKETGATE_KERBEROS_PASSWORD: "x", REALMDESK_KERBEROS_PASSWORD: "x", PRINCIPALARCH_KERBEROS_PASSWORD: "x", KEYTABVAULT_KERBEROS_PASSWORD: "x", AUTHLEDGER_KERBEROS_PASSWORD: "x" }); expect(env.TICKETGATE_KERBEROS_PASSWORD).toBeUndefined(); expect(env.REALMDESK_KERBEROS_PASSWORD).toBeUndefined(); expect(env.PRINCIPALARCH_KERBEROS_PASSWORD).toBeUndefined(); expect(env.KEYTABVAULT_KERBEROS_PASSWORD).toBeUndefined(); expect(env.AUTHLEDGER_KERBEROS_PASSWORD).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_KERBEROS_PASSWORD: "x" }).NEW_VENDOR_KERBEROS_PASSWORD).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_KERBEROS_PASSWORDARY: "x" }).NEW_VENDOR_KERBEROS_PASSWORDARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", KERBEROS_PASSWORD: "x" }).KERBEROS_PASSWORD).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_kerberos_password: "x" }).vendor_kerberos_password).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYKERBEROS_PASSWORD: "x" }).MYKERBEROS_PASSWORD).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", KERBEROS_PASSWORDS: "x" }).KERBEROS_PASSWORDS).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", KERBEROS_PASSWORD_OLD: "x" }).KERBEROS_PASSWORD_OLD).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", KERBEROS_PASSWORD_PREV: "x" }).KERBEROS_PASSWORD_PREV).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", KERBEROS_VENDOR_PASSWORD: "x" }).KERBEROS_VENDOR_PASSWORD).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", KERBEROS_PASSWORD_FILE: "x" }).KERBEROS_PASSWORD_FILE).toBe("x");
  });
});
