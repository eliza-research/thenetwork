import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-database-password-suffix", () => {
  test("harness-isolated-env-database-password-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", TABLEVAULT_DATABASE_PASSWORD: "x", ROWLEDGER_DATABASE_PASSWORD: "x", COLUMNARCHIVE_DATABASE_PASSWORD: "x", QUERYDESK_DATABASE_PASSWORD: "x", INDEXVAULT_DATABASE_PASSWORD: "x" }); expect(env.TABLEVAULT_DATABASE_PASSWORD).toBeUndefined(); expect(env.ROWLEDGER_DATABASE_PASSWORD).toBeUndefined(); expect(env.COLUMNARCHIVE_DATABASE_PASSWORD).toBeUndefined(); expect(env.QUERYDESK_DATABASE_PASSWORD).toBeUndefined(); expect(env.INDEXVAULT_DATABASE_PASSWORD).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_DATABASE_PASSWORD: "x" }).NEW_VENDOR_DATABASE_PASSWORD).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_DATABASE_PASSWORDARY: "x" }).NEW_VENDOR_DATABASE_PASSWORDARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", DATABASE_PASSWORD: "x" }).DATABASE_PASSWORD).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_database_password: "x" }).vendor_database_password).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYDATABASE_PASSWORD: "x" }).MYDATABASE_PASSWORD).toBe("x");
  });
});
