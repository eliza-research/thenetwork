import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-hospitality-keys", () => {
  test("harness-isolated-env-hospitality-keys", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", MEWS_API_KEY: "x", CLOUDBEDS_API_KEY: "x", OPERA_PMS_API_KEY: "x", GUESTY_API_KEY: "x", HOSTAWAY_API_KEY: "x" }); expect(env.MEWS_API_KEY).toBeUndefined(); expect(env.CLOUDBEDS_API_KEY).toBeUndefined(); expect(env.OPERA_PMS_API_KEY).toBeUndefined(); expect(env.GUESTY_API_KEY).toBeUndefined(); expect(env.HOSTAWAY_API_KEY).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1");
  });
});
