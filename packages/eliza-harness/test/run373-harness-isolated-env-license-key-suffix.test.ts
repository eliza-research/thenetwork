import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-license-key-suffix", () => {
  test("harness-isolated-env-license-key-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", STUDIO_LICENSE_KEY: "x", WORKSHOP_LICENSE_KEY: "x", ATELIER_LICENSE_KEY: "x", FOUNDRY_LICENSE_KEY: "x", PRESSROOM_LICENSE_KEY: "x" }); expect(env.STUDIO_LICENSE_KEY).toBeUndefined(); expect(env.WORKSHOP_LICENSE_KEY).toBeUndefined(); expect(env.ATELIER_LICENSE_KEY).toBeUndefined(); expect(env.FOUNDRY_LICENSE_KEY).toBeUndefined(); expect(env.PRESSROOM_LICENSE_KEY).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_LICENSE_KEY: "x" }).NEW_VENDOR_LICENSE_KEY).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_LICENSE_KEYARY: "x" }).NEW_VENDOR_LICENSE_KEYARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", LICENSE_KEY: "x" }).LICENSE_KEY).toBeUndefined();
    expect(isolatedEnv({ PATH: "/usr/bin", vendor_license_key: "x" }).vendor_license_key).toBeUndefined();
    expect(isolatedEnv({ PATH: "/usr/bin", MYLICENSE_KEY: "x" }).MYLICENSE_KEY).toBe("x");
  });
});
