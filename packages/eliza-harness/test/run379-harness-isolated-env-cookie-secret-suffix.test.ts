import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-cookie-secret-suffix", () => {
  test("harness-isolated-env-cookie-secret-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", GINGERBATCH_COOKIE_SECRET: "x", OVENMITT_COOKIE_SECRET: "x", FLOURBIN_COOKIE_SECRET: "x", SUGARJAR_COOKIE_SECRET: "x", BAKINGTRAY_COOKIE_SECRET: "x" }); expect(env.GINGERBATCH_COOKIE_SECRET).toBeUndefined(); expect(env.OVENMITT_COOKIE_SECRET).toBeUndefined(); expect(env.FLOURBIN_COOKIE_SECRET).toBeUndefined(); expect(env.SUGARJAR_COOKIE_SECRET).toBeUndefined(); expect(env.BAKINGTRAY_COOKIE_SECRET).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_COOKIE_SECRET: "x" }).NEW_VENDOR_COOKIE_SECRET).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_COOKIE_SECRETARY: "x" }).NEW_VENDOR_COOKIE_SECRETARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", COOKIE_SECRET: "x" }).COOKIE_SECRET).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_cookie_secret: "x" }).vendor_cookie_secret).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYCOOKIE_SECRET: "x" }).MYCOOKIE_SECRET).toBe("x");
  });
});
