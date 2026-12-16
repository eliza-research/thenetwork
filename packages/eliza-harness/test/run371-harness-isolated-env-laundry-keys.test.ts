import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-laundry-keys", () => {
  test("harness-isolated-env-laundry-keys", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", CLEANCLOUD_API_KEY: "x", RINSE_API_KEY: "x", LAUNDRYLOCKER_API_KEY: "x", FASCLEAN_API_KEY: "x", CURBSIDE_LAUNDRY_API_KEY: "x" }); expect(env.CLEANCLOUD_API_KEY).toBeUndefined(); expect(env.RINSE_API_KEY).toBeUndefined(); expect(env.LAUNDRYLOCKER_API_KEY).toBeUndefined(); expect(env.FASCLEAN_API_KEY).toBeUndefined(); expect(env.CURBSIDE_LAUNDRY_API_KEY).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1");
  });
});
