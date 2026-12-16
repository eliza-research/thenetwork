import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-pet-care-keys", () => {
  test("harness-isolated-env-pet-care-keys", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", ROVER_API_KEY: "x", WAG_API_KEY: "x", GINGR_API_KEY: "x", PETEXEC_API_KEY: "x", TIME_TO_PET_API_KEY: "x" }); expect(env.ROVER_API_KEY).toBeUndefined(); expect(env.WAG_API_KEY).toBeUndefined(); expect(env.GINGR_API_KEY).toBeUndefined(); expect(env.PETEXEC_API_KEY).toBeUndefined(); expect(env.TIME_TO_PET_API_KEY).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1");
  });
});
