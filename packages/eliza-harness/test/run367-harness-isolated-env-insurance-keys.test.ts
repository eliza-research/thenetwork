import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-insurance-keys", () => {
  test("harness-isolated-env-insurance-keys", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", ROOT_INSURANCE_API_KEY: "x", ETHOS_API_KEY: "x", BESTOW_API_KEY: "x", LADDER_API_KEY: "x", LEMONADE_API_KEY: "x" }); expect(env.ROOT_INSURANCE_API_KEY).toBeUndefined(); expect(env.ETHOS_API_KEY).toBeUndefined(); expect(env.BESTOW_API_KEY).toBeUndefined(); expect(env.LADDER_API_KEY).toBeUndefined(); expect(env.LEMONADE_API_KEY).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1");
  });
});
