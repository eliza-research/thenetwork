import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-storage-key-suffix", () => {
  test("harness-isolated-env-storage-key-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", CEDARSHELF_STORAGE_KEY: "x", OAKCABINET_STORAGE_KEY: "x", PINEWARDROBE_STORAGE_KEY: "x", MAPLEDRAWER_STORAGE_KEY: "x", WALNUTCHEST_STORAGE_KEY: "x" }); expect(env.CEDARSHELF_STORAGE_KEY).toBeUndefined(); expect(env.OAKCABINET_STORAGE_KEY).toBeUndefined(); expect(env.PINEWARDROBE_STORAGE_KEY).toBeUndefined(); expect(env.MAPLEDRAWER_STORAGE_KEY).toBeUndefined(); expect(env.WALNUTCHEST_STORAGE_KEY).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_STORAGE_KEY: "x" }).NEW_VENDOR_STORAGE_KEY).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_STORAGE_KEYARY: "x" }).NEW_VENDOR_STORAGE_KEYARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", STORAGE_KEY: "x" }).STORAGE_KEY).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_storage_key: "x" }).vendor_storage_key).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYSTORAGE_KEY: "x" }).MYSTORAGE_KEY).toBe("x");
  });
});
