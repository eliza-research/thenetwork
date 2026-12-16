import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-landscaping-keys", () => {
  test("harness-isolated-env-landscaping-keys", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", ASPIRE_LANDSCAPE_API_KEY: "x", LMN_API_KEY: "x", SINGLEOPS_API_KEY: "x", ARBORGOLD_API_KEY: "x", JOBBER_API_KEY: "x" }); expect(env.ASPIRE_LANDSCAPE_API_KEY).toBeUndefined(); expect(env.LMN_API_KEY).toBeUndefined(); expect(env.SINGLEOPS_API_KEY).toBeUndefined(); expect(env.ARBORGOLD_API_KEY).toBeUndefined(); expect(env.JOBBER_API_KEY).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1");
  });
});
