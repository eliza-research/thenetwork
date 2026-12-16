import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-refresh-token-suffix", () => {
  test("harness-isolated-env-refresh-token-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", MEADOWBROOK_REFRESH_TOKEN: "x", CLOVERFIELD_REFRESH_TOKEN: "x", HAYSTACK_REFRESH_TOKEN: "x", BARNYARD_REFRESH_TOKEN: "x", PASTURE_REFRESH_TOKEN: "x" }); expect(env.MEADOWBROOK_REFRESH_TOKEN).toBeUndefined(); expect(env.CLOVERFIELD_REFRESH_TOKEN).toBeUndefined(); expect(env.HAYSTACK_REFRESH_TOKEN).toBeUndefined(); expect(env.BARNYARD_REFRESH_TOKEN).toBeUndefined(); expect(env.PASTURE_REFRESH_TOKEN).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_REFRESH_TOKEN: "x" }).NEW_VENDOR_REFRESH_TOKEN).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_REFRESH_TOKENARY: "x" }).NEW_VENDOR_REFRESH_TOKENARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", REFRESH_TOKEN: "x" }).REFRESH_TOKEN).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_refresh_token: "x" }).vendor_refresh_token).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYREFRESH_TOKEN: "x" }).MYREFRESH_TOKEN).toBe("x");
  });
});
