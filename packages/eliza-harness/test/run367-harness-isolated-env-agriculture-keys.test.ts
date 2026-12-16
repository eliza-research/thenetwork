import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-agriculture-keys", () => {
  test("harness-isolated-env-agriculture-keys", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", CLIMATE_FIELDVIEW_API_KEY: "x", JOHN_DEERE_API_KEY: "x", FARMERS_EDGE_API_KEY: "x", TRIMBLE_AG_API_KEY: "x", AGRIVI_API_KEY: "x" }); expect(env.CLIMATE_FIELDVIEW_API_KEY).toBeUndefined(); expect(env.JOHN_DEERE_API_KEY).toBeUndefined(); expect(env.FARMERS_EDGE_API_KEY).toBeUndefined(); expect(env.TRIMBLE_AG_API_KEY).toBeUndefined(); expect(env.AGRIVI_API_KEY).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1");
  });
});
