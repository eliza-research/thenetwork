import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-vpn-password-suffix", () => {
  test("harness-isolated-env-vpn-password-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", HIDDENBYWAY_VPN_PASSWORD: "x", PRIVATEROAD_VPN_PASSWORD: "x", HIDDENBRIDGE_VPN_PASSWORD: "x", SECRETBYWAY_VPN_PASSWORD: "x", COVEREDPASSAGE_VPN_PASSWORD: "x" }); expect(env.HIDDENBYWAY_VPN_PASSWORD).toBeUndefined(); expect(env.PRIVATEROAD_VPN_PASSWORD).toBeUndefined(); expect(env.HIDDENBRIDGE_VPN_PASSWORD).toBeUndefined(); expect(env.SECRETBYWAY_VPN_PASSWORD).toBeUndefined(); expect(env.COVEREDPASSAGE_VPN_PASSWORD).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_VPN_PASSWORD: "x" }).NEW_VENDOR_VPN_PASSWORD).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_VPN_PASSWORDARY: "x" }).NEW_VENDOR_VPN_PASSWORDARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", VPN_PASSWORD: "x" }).VPN_PASSWORD).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_vpn_password: "x" }).vendor_vpn_password).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYVPN_PASSWORD: "x" }).MYVPN_PASSWORD).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", VPN_PASSWORDS: "x" }).VPN_PASSWORDS).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", VPN_PASSWORD_OLD: "x" }).VPN_PASSWORD_OLD).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", VPN_PASSWORD_PREV: "x" }).VPN_PASSWORD_PREV).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", VPN_VENDOR_PASSWORD: "x" }).VPN_VENDOR_PASSWORD).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", VPN_PASSWORD_FILE: "x" }).VPN_PASSWORD_FILE).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", VPN_PASSWORD_NEW: "x" }).VPN_PASSWORD_NEW).toBeUndefined();
    expect(isolatedEnv({ PATH: "/usr/bin", VPN_PASSWORD_CURRENT: "x" }).VPN_PASSWORD_CURRENT).toBeUndefined();
    expect(isolatedEnv({ PATH: "/usr/bin", VPN_PASSWORD_PRIMARY: "x" }).VPN_PASSWORD_PRIMARY).toBeUndefined();
    expect(isolatedEnv({ PATH: "/usr/bin", VPN_PASSWORD_ACTIVE: "x" }).VPN_PASSWORD_ACTIVE).toBeUndefined();
  });
});
