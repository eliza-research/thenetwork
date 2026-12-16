import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-energy-keys", () => {
  test("harness-isolated-env-energy-keys", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", ENPHASE_API_KEY: "x", SOLAREDGE_API_KEY: "x", TESLA_API_TOKEN: "x", OCTOPUS_ENERGY_API_KEY: "x", GRIDPOINT_API_KEY: "x" }); expect(env.ENPHASE_API_KEY).toBeUndefined(); expect(env.SOLAREDGE_API_KEY).toBeUndefined(); expect(env.TESLA_API_TOKEN).toBeUndefined(); expect(env.OCTOPUS_ENERGY_API_KEY).toBeUndefined(); expect(env.GRIDPOINT_API_KEY).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1");
  });
});
