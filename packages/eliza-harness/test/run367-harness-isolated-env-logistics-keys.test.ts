import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-logistics-keys", () => {
  test("harness-isolated-env-logistics-keys", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", FOURKITES_API_KEY: "x", CONVOY_API_KEY: "x", UBER_FREIGHT_API_KEY: "x", LOADSMART_API_KEY: "x", COYOTE_API_KEY: "x" }); expect(env.FOURKITES_API_KEY).toBeUndefined(); expect(env.CONVOY_API_KEY).toBeUndefined(); expect(env.UBER_FREIGHT_API_KEY).toBeUndefined(); expect(env.LOADSMART_API_KEY).toBeUndefined(); expect(env.COYOTE_API_KEY).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1");
  });
});
