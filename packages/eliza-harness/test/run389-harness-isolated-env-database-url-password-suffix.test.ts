import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-database-url-password-suffix", () => {
  test("harness-isolated-env-database-url-password-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", TABLELINKLEDGER_DATABASE_URL_PASSWORD: "x", ROWADDRESSVAULT_DATABASE_URL_PASSWORD: "x", COLUMNROUTEDESK_DATABASE_URL_PASSWORD: "x", QUERYLINKARCH_DATABASE_URL_PASSWORD: "x", INDEXROUTEBOX_DATABASE_URL_PASSWORD: "x" }); expect(env.TABLELINKLEDGER_DATABASE_URL_PASSWORD).toBeUndefined(); expect(env.ROWADDRESSVAULT_DATABASE_URL_PASSWORD).toBeUndefined(); expect(env.COLUMNROUTEDESK_DATABASE_URL_PASSWORD).toBeUndefined(); expect(env.QUERYLINKARCH_DATABASE_URL_PASSWORD).toBeUndefined(); expect(env.INDEXROUTEBOX_DATABASE_URL_PASSWORD).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_DATABASE_URL_PASSWORD: "x" }).NEW_VENDOR_DATABASE_URL_PASSWORD).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_DATABASE_URL_PASSWORDARY: "x" }).NEW_VENDOR_DATABASE_URL_PASSWORDARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", DATABASE_URL_PASSWORD: "x" }).DATABASE_URL_PASSWORD).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_database_url_password: "x" }).vendor_database_url_password).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYDATABASE_URL_PASSWORD: "x" }).MYDATABASE_URL_PASSWORD).toBe("x");
  });
});
