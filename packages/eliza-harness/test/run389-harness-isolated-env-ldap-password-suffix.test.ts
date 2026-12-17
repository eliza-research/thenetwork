import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-ldap-password-suffix", () => {
  test("harness-isolated-env-ldap-password-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", BRAMBLEGATE_LDAP_PASSWORD: "x", THISTLEARCH_LDAP_PASSWORD: "x", JUNIPERPOST_LDAP_PASSWORD: "x", HAZELBRIDGE_LDAP_PASSWORD: "x", ROWANTOWER_LDAP_PASSWORD: "x" }); expect(env.BRAMBLEGATE_LDAP_PASSWORD).toBeUndefined(); expect(env.THISTLEARCH_LDAP_PASSWORD).toBeUndefined(); expect(env.JUNIPERPOST_LDAP_PASSWORD).toBeUndefined(); expect(env.HAZELBRIDGE_LDAP_PASSWORD).toBeUndefined(); expect(env.ROWANTOWER_LDAP_PASSWORD).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_LDAP_PASSWORD: "x" }).NEW_VENDOR_LDAP_PASSWORD).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_LDAP_PASSWORDARY: "x" }).NEW_VENDOR_LDAP_PASSWORDARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", LDAP_PASSWORD: "x" }).LDAP_PASSWORD).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_ldap_password: "x" }).vendor_ldap_password).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYLDAP_PASSWORD: "x" }).MYLDAP_PASSWORD).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", LDAP_BIND_PASSWORD: "x" }).LDAP_BIND_PASSWORD).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", LDAP_ADMIN_PASSWORD: "x" }).LDAP_ADMIN_PASSWORD).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", BRAMBLEGATE_LDAP_BIND_PASSWORD: "x" }).BRAMBLEGATE_LDAP_BIND_PASSWORD).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", LDAP_PASSWORD_FILE: "x" }).LDAP_PASSWORD_FILE).toBe("x");
  });
});
