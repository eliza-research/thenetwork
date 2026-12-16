import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-parking-keys", () => {
  test("harness-isolated-env-parking-keys", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", SPOTHERO_API_KEY: "x", PARKMOBILE_API_KEY: "x", FLOWBIRD_API_KEY: "x", PASSPORT_PARKING_API_KEY: "x", T2_SYSTEMS_API_KEY: "x" }); expect(env.SPOTHERO_API_KEY).toBeUndefined(); expect(env.PARKMOBILE_API_KEY).toBeUndefined(); expect(env.FLOWBIRD_API_KEY).toBeUndefined(); expect(env.PASSPORT_PARKING_API_KEY).toBeUndefined(); expect(env.T2_SYSTEMS_API_KEY).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1");
  });
});
