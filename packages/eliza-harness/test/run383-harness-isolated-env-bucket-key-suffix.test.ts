import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-bucket-key-suffix", () => {
  test("harness-isolated-env-bucket-key-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", WATERPAIL_BUCKET_KEY: "x", RAINBARREL_BUCKET_KEY: "x", OAKBARREL_BUCKET_KEY: "x", COPPERPOT_BUCKET_KEY: "x", TINBUCKET_BUCKET_KEY: "x" }); expect(env.WATERPAIL_BUCKET_KEY).toBeUndefined(); expect(env.RAINBARREL_BUCKET_KEY).toBeUndefined(); expect(env.OAKBARREL_BUCKET_KEY).toBeUndefined(); expect(env.COPPERPOT_BUCKET_KEY).toBeUndefined(); expect(env.TINBUCKET_BUCKET_KEY).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_BUCKET_KEY: "x" }).NEW_VENDOR_BUCKET_KEY).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_BUCKET_KEYARY: "x" }).NEW_VENDOR_BUCKET_KEYARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", BUCKET_KEY: "x" }).BUCKET_KEY).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_bucket_key: "x" }).vendor_bucket_key).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYBUCKET_KEY: "x" }).MYBUCKET_KEY).toBe("x");
  });
});
