import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-government-keys", () => {
  test("harness-isolated-env-government-keys", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", SAM_GOV_API_KEY: "x", USAJOBS_API_KEY: "x", DATA_GOV_API_KEY: "x", LOGIN_GOV_API_KEY: "x", ID_ME_API_KEY: "x" }); expect(env.SAM_GOV_API_KEY).toBeUndefined(); expect(env.USAJOBS_API_KEY).toBeUndefined(); expect(env.DATA_GOV_API_KEY).toBeUndefined(); expect(env.LOGIN_GOV_API_KEY).toBeUndefined(); expect(env.ID_ME_API_KEY).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1");
  });
});
