import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-automotive-keys", () => {
  test("harness-isolated-env-automotive-keys", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", DEALERTRACK_API_KEY: "x", CDK_GLOBAL_API_KEY: "x", REYNOLDS_API_KEY: "x", TEKION_API_KEY: "x", VINSOLUTIONS_API_KEY: "x" }); expect(env.DEALERTRACK_API_KEY).toBeUndefined(); expect(env.CDK_GLOBAL_API_KEY).toBeUndefined(); expect(env.REYNOLDS_API_KEY).toBeUndefined(); expect(env.TEKION_API_KEY).toBeUndefined(); expect(env.VINSOLUTIONS_API_KEY).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1");
  });
});
