import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-endpoint-security-keys", () => {
  test("harness-isolated-env-endpoint-security-keys", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", CROWDSTRIKE_API_KEY: "x", SENTINELONE_API_KEY: "x", PALO_ALTO_API_KEY: "x", FORTINET_API_KEY: "x", ZSCALER_API_KEY: "x" }); expect(env.CROWDSTRIKE_API_KEY).toBeUndefined(); expect(env.SENTINELONE_API_KEY).toBeUndefined(); expect(env.PALO_ALTO_API_KEY).toBeUndefined(); expect(env.FORTINET_API_KEY).toBeUndefined(); expect(env.ZSCALER_API_KEY).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1");
  });
});
