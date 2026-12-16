import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-nonprofit-keys", () => {
  test("harness-isolated-env-nonprofit-keys", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", BLACKBAUD_API_KEY: "x", BLOOMERANG_API_KEY: "x", DONORBOX_API_KEY: "x", CLASSY_API_KEY: "x", NEON_CRM_API_KEY: "x" }); expect(env.BLACKBAUD_API_KEY).toBeUndefined(); expect(env.BLOOMERANG_API_KEY).toBeUndefined(); expect(env.DONORBOX_API_KEY).toBeUndefined(); expect(env.CLASSY_API_KEY).toBeUndefined(); expect(env.NEON_CRM_API_KEY).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1");
  });
});
