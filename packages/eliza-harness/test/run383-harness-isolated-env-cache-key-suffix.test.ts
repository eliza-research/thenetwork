import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-cache-key-suffix", () => {
  test("harness-isolated-env-cache-key-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", PANTRYSHELF_CACHE_KEY: "x", ROOTCELLAR_CACHE_KEY: "x", ICEROOM_CACHE_KEY: "x", LARDERDOOR_CACHE_KEY: "x", STOREROOM_CACHE_KEY: "x" }); expect(env.PANTRYSHELF_CACHE_KEY).toBeUndefined(); expect(env.ROOTCELLAR_CACHE_KEY).toBeUndefined(); expect(env.ICEROOM_CACHE_KEY).toBeUndefined(); expect(env.LARDERDOOR_CACHE_KEY).toBeUndefined(); expect(env.STOREROOM_CACHE_KEY).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_CACHE_KEY: "x" }).NEW_VENDOR_CACHE_KEY).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_CACHE_KEYARY: "x" }).NEW_VENDOR_CACHE_KEYARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", CACHE_KEY: "x" }).CACHE_KEY).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_cache_key: "x" }).vendor_cache_key).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYCACHE_KEY: "x" }).MYCACHE_KEY).toBe("x");
  });
});
