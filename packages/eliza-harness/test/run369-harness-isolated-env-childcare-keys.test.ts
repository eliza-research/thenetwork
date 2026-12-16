import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-childcare-keys", () => {
  test("harness-isolated-env-childcare-keys", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", BRIGHTWHEEL_API_KEY: "x", PROCARE_API_KEY: "x", LILLIO_API_KEY: "x", TADPOLES_API_KEY: "x", PLAYGROUND_CHILDCARE_API_KEY: "x" }); expect(env.BRIGHTWHEEL_API_KEY).toBeUndefined(); expect(env.PROCARE_API_KEY).toBeUndefined(); expect(env.LILLIO_API_KEY).toBeUndefined(); expect(env.TADPOLES_API_KEY).toBeUndefined(); expect(env.PLAYGROUND_CHILDCARE_API_KEY).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1");
  });
});
