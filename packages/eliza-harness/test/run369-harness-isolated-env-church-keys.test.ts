import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-church-keys", () => {
  test("harness-isolated-env-church-keys", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", PLANNING_CENTER_API_KEY: "x", BREEZE_CHMS_API_KEY: "x", PUSHPAY_API_KEY: "x", TITHELY_API_KEY: "x", SUBSPLASH_API_KEY: "x" }); expect(env.PLANNING_CENTER_API_KEY).toBeUndefined(); expect(env.BREEZE_CHMS_API_KEY).toBeUndefined(); expect(env.PUSHPAY_API_KEY).toBeUndefined(); expect(env.TITHELY_API_KEY).toBeUndefined(); expect(env.SUBSPLASH_API_KEY).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1");
  });
});
