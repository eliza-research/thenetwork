import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-transit-keys", () => {
  test("harness-isolated-env-transit-keys", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", TRANSLOC_API_KEY: "x", SWIFTLY_API_KEY: "x", TRAPEZE_API_KEY: "x", REMIX_TRANSIT_API_KEY: "x", CUBIC_TRANSIT_API_KEY: "x" }); expect(env.TRANSLOC_API_KEY).toBeUndefined(); expect(env.SWIFTLY_API_KEY).toBeUndefined(); expect(env.TRAPEZE_API_KEY).toBeUndefined(); expect(env.REMIX_TRANSIT_API_KEY).toBeUndefined(); expect(env.CUBIC_TRANSIT_API_KEY).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1");
  });
});
