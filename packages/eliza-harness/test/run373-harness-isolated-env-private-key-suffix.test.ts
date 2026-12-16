import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-private-key-suffix", () => {
  test("harness-isolated-env-private-key-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", SIGNET_PRIVATE_KEY: "x", SEAL_PRIVATE_KEY: "x", NOTARY_PRIVATE_KEY: "x", EMBLEM_PRIVATE_KEY: "x", CREST_PRIVATE_KEY: "x" }); expect(env.SIGNET_PRIVATE_KEY).toBeUndefined(); expect(env.SEAL_PRIVATE_KEY).toBeUndefined(); expect(env.NOTARY_PRIVATE_KEY).toBeUndefined(); expect(env.EMBLEM_PRIVATE_KEY).toBeUndefined(); expect(env.CREST_PRIVATE_KEY).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_PRIVATE_KEY: "x" }).NEW_VENDOR_PRIVATE_KEY).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_PRIVATE_KEYARY: "x" }).NEW_VENDOR_PRIVATE_KEYARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", PRIVATE_KEY: "x" }).PRIVATE_KEY).toBeUndefined();
    expect(isolatedEnv({ PATH: "/usr/bin", vendor_private_key: "x" }).vendor_private_key).toBeUndefined();
    expect(isolatedEnv({ PATH: "/usr/bin", MYPRIVATE_KEY: "x" }).MYPRIVATE_KEY).toBe("x");
  });
});
