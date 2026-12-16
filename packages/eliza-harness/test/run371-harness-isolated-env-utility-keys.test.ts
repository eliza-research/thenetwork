import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-utility-keys", () => {
  test("harness-isolated-env-utility-keys", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", OPOWER_API_KEY: "x", BIDGELY_API_KEY: "x", UPLIGHT_API_KEY: "x", SENSE_ENERGY_API_KEY: "x", EMPORIA_API_KEY: "x" }); expect(env.OPOWER_API_KEY).toBeUndefined(); expect(env.BIDGELY_API_KEY).toBeUndefined(); expect(env.UPLIGHT_API_KEY).toBeUndefined(); expect(env.SENSE_ENERGY_API_KEY).toBeUndefined(); expect(env.EMPORIA_API_KEY).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1");
  });
});
