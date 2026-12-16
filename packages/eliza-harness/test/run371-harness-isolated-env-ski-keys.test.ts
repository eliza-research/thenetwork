import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-ski-keys", () => {
  test("harness-isolated-env-ski-keys", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", ASPENWARE_API_KEY: "x", LIFTLOGIC_API_KEY: "x", INNTOPIA_API_KEY: "x", SKIDATA_API_KEY: "x", CONNECTGO_API_KEY: "x" }); expect(env.ASPENWARE_API_KEY).toBeUndefined(); expect(env.LIFTLOGIC_API_KEY).toBeUndefined(); expect(env.INNTOPIA_API_KEY).toBeUndefined(); expect(env.SKIDATA_API_KEY).toBeUndefined(); expect(env.CONNECTGO_API_KEY).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1");
  });
});
