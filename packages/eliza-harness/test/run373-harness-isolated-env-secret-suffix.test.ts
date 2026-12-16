import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-secret-suffix", () => {
  test("harness-isolated-env-secret-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", TIDEPOOL_SECRET: "x", HARBORLIGHT_SECRET: "x", SEAGLASS_SECRET: "x", CORALBAY_SECRET: "x", ANCHORPOINT_SECRET: "x" }); expect(env.TIDEPOOL_SECRET).toBeUndefined(); expect(env.HARBORLIGHT_SECRET).toBeUndefined(); expect(env.SEAGLASS_SECRET).toBeUndefined(); expect(env.CORALBAY_SECRET).toBeUndefined(); expect(env.ANCHORPOINT_SECRET).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_SECRET: "x" }).NEW_VENDOR_SECRET).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_SECRETARY: "x" }).NEW_VENDOR_SECRETARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", SECRET: "x" }).SECRET).toBeUndefined();
    expect(isolatedEnv({ PATH: "/usr/bin", vendor_secret: "x" }).vendor_secret).toBeUndefined();
    expect(isolatedEnv({ PATH: "/usr/bin", MYSECRET: "x" }).MYSECRET).toBe("x");
  });
});
