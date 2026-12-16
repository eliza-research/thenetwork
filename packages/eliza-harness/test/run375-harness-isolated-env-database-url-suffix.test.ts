import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-database-url-suffix", () => {
  test("harness-isolated-env-database-url-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", KEYSTONE_DATABASE_URL: "x", CAPSTONE_DATABASE_URL: "x", CORNERSTONE_DATABASE_URL: "x", BEDROCK_DATABASE_URL: "x", FOUNDATION_DATABASE_URL: "x" }); expect(env.KEYSTONE_DATABASE_URL).toBeUndefined(); expect(env.CAPSTONE_DATABASE_URL).toBeUndefined(); expect(env.CORNERSTONE_DATABASE_URL).toBeUndefined(); expect(env.BEDROCK_DATABASE_URL).toBeUndefined(); expect(env.FOUNDATION_DATABASE_URL).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_DATABASE_URL: "x" }).NEW_VENDOR_DATABASE_URL).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_DATABASE_URLARY: "x" }).NEW_VENDOR_DATABASE_URLARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", DATABASE_URL: "x" }).DATABASE_URL).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_database_url: "x" }).vendor_database_url).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYDATABASE_URL: "x" }).MYDATABASE_URL).toBe("x");
  });
});
