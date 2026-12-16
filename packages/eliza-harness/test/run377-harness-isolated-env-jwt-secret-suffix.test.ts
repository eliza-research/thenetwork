import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-jwt-secret-suffix", () => {
  test("harness-isolated-env-jwt-secret-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", HARBORBELL_JWT_SECRET: "x", DOCKSIDE_JWT_SECRET: "x", PIERHEAD_JWT_SECRET: "x", WHARF_JWT_SECRET: "x", MOORING_JWT_SECRET: "x" }); expect(env.HARBORBELL_JWT_SECRET).toBeUndefined(); expect(env.DOCKSIDE_JWT_SECRET).toBeUndefined(); expect(env.PIERHEAD_JWT_SECRET).toBeUndefined(); expect(env.WHARF_JWT_SECRET).toBeUndefined(); expect(env.MOORING_JWT_SECRET).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_JWT_SECRET: "x" }).NEW_VENDOR_JWT_SECRET).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_JWT_SECRETARY: "x" }).NEW_VENDOR_JWT_SECRETARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", JWT_SECRET: "x" }).JWT_SECRET).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_jwt_secret: "x" }).vendor_jwt_secret).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYJWT_SECRET: "x" }).MYJWT_SECRET).toBe("x");
  });
});
