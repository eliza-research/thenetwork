import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-carwash-keys", () => {
  test("harness-isolated-env-carwash-keys", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", EVERWASH_API_KEY: "x", WASHIFY_API_KEY: "x", PATHEON_API_KEY: "x", DRB_SYSTEMS_API_KEY: "x", SONNYS_CARWASH_API_KEY: "x" }); expect(env.EVERWASH_API_KEY).toBeUndefined(); expect(env.WASHIFY_API_KEY).toBeUndefined(); expect(env.PATHEON_API_KEY).toBeUndefined(); expect(env.DRB_SYSTEMS_API_KEY).toBeUndefined(); expect(env.SONNYS_CARWASH_API_KEY).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1");
  });
});
