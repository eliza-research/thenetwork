import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-senior-care-keys", () => {
  test("harness-isolated-env-senior-care-keys", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", AXISCARE_API_KEY: "x", WELLSKY_API_KEY: "x", CLEARCARE_API_KEY: "x", HONOR_CARE_API_KEY: "x", CARE_COM_API_KEY: "x" }); expect(env.AXISCARE_API_KEY).toBeUndefined(); expect(env.WELLSKY_API_KEY).toBeUndefined(); expect(env.CLEARCARE_API_KEY).toBeUndefined(); expect(env.HONOR_CARE_API_KEY).toBeUndefined(); expect(env.CARE_COM_API_KEY).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1");
  });
});
