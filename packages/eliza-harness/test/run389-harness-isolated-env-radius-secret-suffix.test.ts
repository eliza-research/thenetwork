import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-radius-secret-suffix", () => {
  test("harness-isolated-env-radius-secret-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", AMBERRELAY_RADIUS_SECRET: "x", VIOLETRELAY_RADIUS_SECRET: "x", COBALTRELAY_RADIUS_SECRET: "x", SCARLETRELAY_RADIUS_SECRET: "x", INDIGORELAY_RADIUS_SECRET: "x" }); expect(env.AMBERRELAY_RADIUS_SECRET).toBeUndefined(); expect(env.VIOLETRELAY_RADIUS_SECRET).toBeUndefined(); expect(env.COBALTRELAY_RADIUS_SECRET).toBeUndefined(); expect(env.SCARLETRELAY_RADIUS_SECRET).toBeUndefined(); expect(env.INDIGORELAY_RADIUS_SECRET).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_RADIUS_SECRET: "x" }).NEW_VENDOR_RADIUS_SECRET).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_RADIUS_SECRETARY: "x" }).NEW_VENDOR_RADIUS_SECRETARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", RADIUS_SECRET: "x" }).RADIUS_SECRET).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_radius_secret: "x" }).vendor_radius_secret).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYRADIUS_SECRET: "x" }).MYRADIUS_SECRET).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", AMBERRELAY_RADIUS_SECRET_OLD: "x" }).AMBERRELAY_RADIUS_SECRET_OLD).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", VIOLETRELAY_RADIUS_SECRET_PREV: "x" }).VIOLETRELAY_RADIUS_SECRET_PREV).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", COBALTRELAY_RADIUS_SECRETS: "x" }).COBALTRELAY_RADIUS_SECRETS).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_RADIUS_SECRETARY: "x" }).NEW_VENDOR_RADIUS_SECRETARY).toBe("x");
  });
});
