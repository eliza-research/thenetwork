import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-access-token-suffix", () => {
  test("harness-isolated-env-access-token-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", SNOWDRIFT_ACCESS_TOKEN: "x", ICICLE_ACCESS_TOKEN: "x", FROSTPANE_ACCESS_TOKEN: "x", BLIZZARD_ACCESS_TOKEN: "x", HAILSTONE_ACCESS_TOKEN: "x" }); expect(env.SNOWDRIFT_ACCESS_TOKEN).toBeUndefined(); expect(env.ICICLE_ACCESS_TOKEN).toBeUndefined(); expect(env.FROSTPANE_ACCESS_TOKEN).toBeUndefined(); expect(env.BLIZZARD_ACCESS_TOKEN).toBeUndefined(); expect(env.HAILSTONE_ACCESS_TOKEN).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_ACCESS_TOKEN: "x" }).NEW_VENDOR_ACCESS_TOKEN).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_ACCESS_TOKENARY: "x" }).NEW_VENDOR_ACCESS_TOKENARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", ACCESS_TOKEN: "x" }).ACCESS_TOKEN).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_access_token: "x" }).vendor_access_token).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYACCESS_TOKEN: "x" }).MYACCESS_TOKEN).toBe("x");
  });
});
