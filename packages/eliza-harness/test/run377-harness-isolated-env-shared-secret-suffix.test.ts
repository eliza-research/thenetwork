import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-shared-secret-suffix", () => {
  test("harness-isolated-env-shared-secret-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", OBSIDIAN_SHARED_SECRET: "x", BASALT_SHARED_SECRET: "x", GRANITE_SHARED_SECRET: "x", MARBLE_SHARED_SECRET: "x", SLATE_SHARED_SECRET: "x" }); expect(env.OBSIDIAN_SHARED_SECRET).toBeUndefined(); expect(env.BASALT_SHARED_SECRET).toBeUndefined(); expect(env.GRANITE_SHARED_SECRET).toBeUndefined(); expect(env.MARBLE_SHARED_SECRET).toBeUndefined(); expect(env.SLATE_SHARED_SECRET).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_SHARED_SECRET: "x" }).NEW_VENDOR_SHARED_SECRET).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_SHARED_SECRETARY: "x" }).NEW_VENDOR_SHARED_SECRETARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", SHARED_SECRET: "x" }).SHARED_SECRET).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_shared_secret: "x" }).vendor_shared_secret).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYSHARED_SECRET: "x" }).MYSHARED_SECRET).toBe("x");
  });
});
