import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-csrf-token-suffix", () => {
  test("harness-isolated-env-csrf-token-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", DRAWBRIDGE_CSRF_TOKEN: "x", PORTCULLIS_CSRF_TOKEN: "x", MOATWATER_CSRF_TOKEN: "x", CASTLEGATE_CSRF_TOKEN: "x", WATCHTOWER_CSRF_TOKEN: "x" }); expect(env.DRAWBRIDGE_CSRF_TOKEN).toBeUndefined(); expect(env.PORTCULLIS_CSRF_TOKEN).toBeUndefined(); expect(env.MOATWATER_CSRF_TOKEN).toBeUndefined(); expect(env.CASTLEGATE_CSRF_TOKEN).toBeUndefined(); expect(env.WATCHTOWER_CSRF_TOKEN).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_CSRF_TOKEN: "x" }).NEW_VENDOR_CSRF_TOKEN).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_CSRF_TOKENARY: "x" }).NEW_VENDOR_CSRF_TOKENARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", CSRF_TOKEN: "x" }).CSRF_TOKEN).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_csrf_token: "x" }).vendor_csrf_token).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYCSRF_TOKEN: "x" }).MYCSRF_TOKEN).toBe("x");
  });
});
