import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-api-key-suffix", () => {
  test("harness-isolated-env-api-key-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", TIDEPOOL_API_KEY: "x", HARBORLIGHT_API_KEY: "x", SEAGLASS_API_KEY: "x", CORALBAY_API_KEY: "x", ANCHORPOINT_API_KEY: "x" }); expect(env.TIDEPOOL_API_KEY).toBeUndefined(); expect(env.HARBORLIGHT_API_KEY).toBeUndefined(); expect(env.SEAGLASS_API_KEY).toBeUndefined(); expect(env.CORALBAY_API_KEY).toBeUndefined(); expect(env.ANCHORPOINT_API_KEY).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_API_KEY: "x" }).NEW_VENDOR_API_KEY).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_API_KEYARY: "x" }).NEW_VENDOR_API_KEYARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", API_KEY: "x" }).API_KEY).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_api_key: "x" }).vendor_api_key).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYAPI_KEY: "x" }).MYAPI_KEY).toBe("x");
  });
});
