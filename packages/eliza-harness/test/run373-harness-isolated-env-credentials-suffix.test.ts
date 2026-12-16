import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-credentials-suffix", () => {
  test("harness-isolated-env-credentials-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", PORTAL_CREDENTIALS: "x", CONSOLE_CREDENTIALS: "x", DASHBOARD_CREDENTIALS: "x", GATEWAY_CREDENTIALS: "x", HELPDESK_CREDENTIALS: "x" }); expect(env.PORTAL_CREDENTIALS).toBeUndefined(); expect(env.CONSOLE_CREDENTIALS).toBeUndefined(); expect(env.DASHBOARD_CREDENTIALS).toBeUndefined(); expect(env.GATEWAY_CREDENTIALS).toBeUndefined(); expect(env.HELPDESK_CREDENTIALS).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_CREDENTIALS: "x" }).NEW_VENDOR_CREDENTIALS).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_CREDENTIALSARY: "x" }).NEW_VENDOR_CREDENTIALSARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", CREDENTIALS: "x" }).CREDENTIALS).toBeUndefined();
    expect(isolatedEnv({ PATH: "/usr/bin", vendor_credentials: "x" }).vendor_credentials).toBeUndefined();
    expect(isolatedEnv({ PATH: "/usr/bin", MYCREDENTIALS: "x" }).MYCREDENTIALS).toBe("x");
  });
});
