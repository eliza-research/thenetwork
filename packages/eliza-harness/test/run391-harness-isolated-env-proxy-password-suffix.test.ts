import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-proxy-password-suffix", () => {
  test("harness-isolated-env-proxy-password-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", RELAYPOST_PROXY_PASSWORD: "x", MIDDLEGATE_PROXY_PASSWORD: "x", STANDINARCH_PROXY_PASSWORD: "x", ENVOYDESK_PROXY_PASSWORD: "x", DEPUTYBRIDGE_PROXY_PASSWORD: "x" }); expect(env.RELAYPOST_PROXY_PASSWORD).toBeUndefined(); expect(env.MIDDLEGATE_PROXY_PASSWORD).toBeUndefined(); expect(env.STANDINARCH_PROXY_PASSWORD).toBeUndefined(); expect(env.ENVOYDESK_PROXY_PASSWORD).toBeUndefined(); expect(env.DEPUTYBRIDGE_PROXY_PASSWORD).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_PROXY_PASSWORD: "x" }).NEW_VENDOR_PROXY_PASSWORD).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_PROXY_PASSWORDARY: "x" }).NEW_VENDOR_PROXY_PASSWORDARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", PROXY_PASSWORD: "x" }).PROXY_PASSWORD).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_proxy_password: "x" }).vendor_proxy_password).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYPROXY_PASSWORD: "x" }).MYPROXY_PASSWORD).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", PROXY_PASSWORDS: "x" }).PROXY_PASSWORDS).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", PROXY_PASSWORD_OLD: "x" }).PROXY_PASSWORD_OLD).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", PROXY_PASSWORD_PREV: "x" }).PROXY_PASSWORD_PREV).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", PROXY_VENDOR_PASSWORD: "x" }).PROXY_VENDOR_PASSWORD).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", PROXY_PASSWORD_FILE: "x" }).PROXY_PASSWORD_FILE).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", PROXY_PASSWORD_NEW: "x" }).PROXY_PASSWORD_NEW).toBeUndefined();
    expect(isolatedEnv({ PATH: "/usr/bin", PROXY_PASSWORD_CURRENT: "x" }).PROXY_PASSWORD_CURRENT).toBeUndefined();
    expect(isolatedEnv({ PATH: "/usr/bin", PROXY_PASSWORD_PRIMARY: "x" }).PROXY_PASSWORD_PRIMARY).toBeUndefined();
    expect(isolatedEnv({ PATH: "/usr/bin", PROXY_PASSWORD_ACTIVE: "x" }).PROXY_PASSWORD_ACTIVE).toBeUndefined();
  });
});
