import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-mnemonic-suffix", () => {
  test("harness-isolated-env-mnemonic-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", PORTAL_MNEMONIC: "x", CONSOLE_MNEMONIC: "x", DASHBOARD_MNEMONIC: "x", GATEWAY_MNEMONIC: "x", HELPDESK_MNEMONIC: "x" }); expect(env.PORTAL_MNEMONIC).toBeUndefined(); expect(env.CONSOLE_MNEMONIC).toBeUndefined(); expect(env.DASHBOARD_MNEMONIC).toBeUndefined(); expect(env.GATEWAY_MNEMONIC).toBeUndefined(); expect(env.HELPDESK_MNEMONIC).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_MNEMONIC: "x" }).NEW_VENDOR_MNEMONIC).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_MNEMONICARY: "x" }).NEW_VENDOR_MNEMONICARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", MNEMONIC: "x" }).MNEMONIC).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_mnemonic: "x" }).vendor_mnemonic).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYMNEMONIC: "x" }).MYMNEMONIC).toBe("x");
  });
});
