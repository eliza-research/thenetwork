import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-cleaning-keys", () => {
  test("harness-isolated-env-cleaning-keys", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", ZENMAID_API_KEY: "x", LAUNCH27_API_KEY: "x", MAIDCENTRAL_API_KEY: "x", SWEPT_API_KEY: "x", MAIDPRO_API_KEY: "x" }); expect(env.ZENMAID_API_KEY).toBeUndefined(); expect(env.LAUNCH27_API_KEY).toBeUndefined(); expect(env.MAIDCENTRAL_API_KEY).toBeUndefined(); expect(env.SWEPT_API_KEY).toBeUndefined(); expect(env.MAIDPRO_API_KEY).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1");
  });
});
