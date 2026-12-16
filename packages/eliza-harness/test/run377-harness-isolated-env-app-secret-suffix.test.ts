import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-app-secret-suffix", () => {
  test("harness-isolated-env-app-secret-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", QUILLFEATHER_APP_SECRET: "x", INKWELL_APP_SECRET: "x", PARCHMENT_APP_SECRET: "x", BLOTTER_APP_SECRET: "x", SCRIBE_APP_SECRET: "x" }); expect(env.QUILLFEATHER_APP_SECRET).toBeUndefined(); expect(env.INKWELL_APP_SECRET).toBeUndefined(); expect(env.PARCHMENT_APP_SECRET).toBeUndefined(); expect(env.BLOTTER_APP_SECRET).toBeUndefined(); expect(env.SCRIBE_APP_SECRET).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_APP_SECRET: "x" }).NEW_VENDOR_APP_SECRET).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_APP_SECRETARY: "x" }).NEW_VENDOR_APP_SECRETARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", APP_SECRET: "x" }).APP_SECRET).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_app_secret: "x" }).vendor_app_secret).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYAPP_SECRET: "x" }).MYAPP_SECRET).toBe("x");
  });
});
