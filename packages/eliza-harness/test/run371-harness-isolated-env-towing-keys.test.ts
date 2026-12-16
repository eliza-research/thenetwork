import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-towing-keys", () => {
  test("harness-isolated-env-towing-keys", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", TOWBOOK_API_KEY: "x", OMADI_API_KEY: "x", DISPATCH_ANYWHERE_API_KEY: "x", BEACON_TOWING_API_KEY: "x", TOWSPECS_API_KEY: "x" }); expect(env.TOWBOOK_API_KEY).toBeUndefined(); expect(env.OMADI_API_KEY).toBeUndefined(); expect(env.DISPATCH_ANYWHERE_API_KEY).toBeUndefined(); expect(env.BEACON_TOWING_API_KEY).toBeUndefined(); expect(env.TOWSPECS_API_KEY).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1");
    expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_API_KEY: "x" }).NEW_VENDOR_API_KEY).toBeUndefined();
  });
});
