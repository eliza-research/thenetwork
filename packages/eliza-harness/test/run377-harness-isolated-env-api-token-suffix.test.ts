import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-api-token-suffix", () => {
  test("harness-isolated-env-api-token-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", TIDECHART_API_TOKEN: "x", SANDBAR_API_TOKEN: "x", BREAKWATER_API_TOKEN: "x", SHOAL_API_TOKEN: "x", LAGOON_API_TOKEN: "x" }); expect(env.TIDECHART_API_TOKEN).toBeUndefined(); expect(env.SANDBAR_API_TOKEN).toBeUndefined(); expect(env.BREAKWATER_API_TOKEN).toBeUndefined(); expect(env.SHOAL_API_TOKEN).toBeUndefined(); expect(env.LAGOON_API_TOKEN).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_API_TOKEN: "x" }).NEW_VENDOR_API_TOKEN).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_API_TOKENARY: "x" }).NEW_VENDOR_API_TOKENARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", API_TOKEN: "x" }).API_TOKEN).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_api_token: "x" }).vendor_api_token).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYAPI_TOKEN: "x" }).MYAPI_TOKEN).toBe("x");
  });
});
