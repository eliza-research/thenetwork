import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-api-secret-suffix", () => {
  test("harness-isolated-env-api-secret-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", VINEYARD_API_SECRET: "x", ORCHARDROW_API_SECRET: "x", CIDERPRESS_API_SECRET: "x", TRELLIS_API_SECRET: "x", HARVEST_API_SECRET: "x" }); expect(env.VINEYARD_API_SECRET).toBeUndefined(); expect(env.ORCHARDROW_API_SECRET).toBeUndefined(); expect(env.CIDERPRESS_API_SECRET).toBeUndefined(); expect(env.TRELLIS_API_SECRET).toBeUndefined(); expect(env.HARVEST_API_SECRET).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_API_SECRET: "x" }).NEW_VENDOR_API_SECRET).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_API_SECRETARY: "x" }).NEW_VENDOR_API_SECRETARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", API_SECRET: "x" }).API_SECRET).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_api_secret: "x" }).vendor_api_secret).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYAPI_SECRET: "x" }).MYAPI_SECRET).toBe("x");
  });
});
