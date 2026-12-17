import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-wifi-password-suffix", () => {
  test("harness-isolated-env-wifi-password-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", MEADOWSIGNAL_WIFI_PASSWORD: "x", ORCHARDSIGNAL_WIFI_PASSWORD: "x", HARVESTSIGNAL_WIFI_PASSWORD: "x", WILLOWSIGNAL_WIFI_PASSWORD: "x", BIRCHSIGNAL_WIFI_PASSWORD: "x" }); expect(env.MEADOWSIGNAL_WIFI_PASSWORD).toBeUndefined(); expect(env.ORCHARDSIGNAL_WIFI_PASSWORD).toBeUndefined(); expect(env.HARVESTSIGNAL_WIFI_PASSWORD).toBeUndefined(); expect(env.WILLOWSIGNAL_WIFI_PASSWORD).toBeUndefined(); expect(env.BIRCHSIGNAL_WIFI_PASSWORD).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_WIFI_PASSWORD: "x" }).NEW_VENDOR_WIFI_PASSWORD).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_WIFI_PASSWORDARY: "x" }).NEW_VENDOR_WIFI_PASSWORDARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", WIFI_PASSWORD: "x" }).WIFI_PASSWORD).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_wifi_password: "x" }).vendor_wifi_password).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYWIFI_PASSWORD: "x" }).MYWIFI_PASSWORD).toBe("x");
  });
});
