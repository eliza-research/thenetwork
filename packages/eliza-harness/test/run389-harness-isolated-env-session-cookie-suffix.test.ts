import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-session-cookie-suffix", () => {
  test("harness-isolated-env-session-cookie-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", TEACUPSESSION_SESSION_COOKIE: "x", BISCUITJAR_SESSION_COOKIE: "x", SHORTBREADTIN_SESSION_COOKIE: "x", GINGERCRUMB_SESSION_COOKIE: "x", OATCAKEBOX_SESSION_COOKIE: "x" }); expect(env.TEACUPSESSION_SESSION_COOKIE).toBeUndefined(); expect(env.BISCUITJAR_SESSION_COOKIE).toBeUndefined(); expect(env.SHORTBREADTIN_SESSION_COOKIE).toBeUndefined(); expect(env.GINGERCRUMB_SESSION_COOKIE).toBeUndefined(); expect(env.OATCAKEBOX_SESSION_COOKIE).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_SESSION_COOKIE: "x" }).NEW_VENDOR_SESSION_COOKIE).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_SESSION_COOKIEARY: "x" }).NEW_VENDOR_SESSION_COOKIEARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", SESSION_COOKIE: "x" }).SESSION_COOKIE).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_session_cookie: "x" }).vendor_session_cookie).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYSESSION_COOKIE: "x" }).MYSESSION_COOKIE).toBe("x");
  });
});
