import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-waste-keys", () => {
  test("harness-isolated-env-waste-keys", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", RUBICON_API_KEY: "x", ROUTEWARE_API_KEY: "x", TRUX_API_KEY: "x", HAULER_HERO_API_KEY: "x", WASTE_HARMONICS_API_KEY: "x" }); expect(env.RUBICON_API_KEY).toBeUndefined(); expect(env.ROUTEWARE_API_KEY).toBeUndefined(); expect(env.TRUX_API_KEY).toBeUndefined(); expect(env.HAULER_HERO_API_KEY).toBeUndefined(); expect(env.WASTE_HARMONICS_API_KEY).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1");
  });
});
