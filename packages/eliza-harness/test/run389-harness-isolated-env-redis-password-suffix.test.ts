import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-redis-password-suffix", () => {
  test("harness-isolated-env-redis-password-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", CRIMSONCACHE_REDIS_PASSWORD: "x", SCARLETCACHE_REDIS_PASSWORD: "x", RUBYCACHE_REDIS_PASSWORD: "x", GARNETCACHE_REDIS_PASSWORD: "x", CHERRYCACHE_REDIS_PASSWORD: "x" }); expect(env.CRIMSONCACHE_REDIS_PASSWORD).toBeUndefined(); expect(env.SCARLETCACHE_REDIS_PASSWORD).toBeUndefined(); expect(env.RUBYCACHE_REDIS_PASSWORD).toBeUndefined(); expect(env.GARNETCACHE_REDIS_PASSWORD).toBeUndefined(); expect(env.CHERRYCACHE_REDIS_PASSWORD).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_REDIS_PASSWORD: "x" }).NEW_VENDOR_REDIS_PASSWORD).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_REDIS_PASSWORDARY: "x" }).NEW_VENDOR_REDIS_PASSWORDARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", REDIS_PASSWORD: "x" }).REDIS_PASSWORD).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_redis_password: "x" }).vendor_redis_password).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYREDIS_PASSWORD: "x" }).MYREDIS_PASSWORD).toBe("x");
  });
});
