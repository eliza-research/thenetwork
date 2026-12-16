import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-moving-storage-keys", () => {
  test("harness-isolated-env-moving-storage-keys", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", SMARTMOVING_API_KEY: "x", SUPERMOVE_API_KEY: "x", STORABLE_API_KEY: "x", CUBBY_STORAGE_API_KEY: "x", STORAGEPUG_API_KEY: "x" }); expect(env.SMARTMOVING_API_KEY).toBeUndefined(); expect(env.SUPERMOVE_API_KEY).toBeUndefined(); expect(env.STORABLE_API_KEY).toBeUndefined(); expect(env.CUBBY_STORAGE_API_KEY).toBeUndefined(); expect(env.STORAGEPUG_API_KEY).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1");
  });
});
