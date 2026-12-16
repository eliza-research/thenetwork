import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-recruiting-keys", () => {
  test("harness-isolated-env-recruiting-keys", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", WORKDAY_API_KEY: "x", GREENHOUSE_API_KEY: "x", LEVER_API_KEY: "x", ASHBY_API_KEY: "x", SMARTRECRUITERS_API_KEY: "x" }); expect(env.WORKDAY_API_KEY).toBeUndefined(); expect(env.GREENHOUSE_API_KEY).toBeUndefined(); expect(env.LEVER_API_KEY).toBeUndefined(); expect(env.ASHBY_API_KEY).toBeUndefined(); expect(env.SMARTRECRUITERS_API_KEY).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1");
  });
});
