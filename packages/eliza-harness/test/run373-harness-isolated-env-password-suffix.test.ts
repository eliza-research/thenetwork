import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-password-suffix", () => {
  test("harness-isolated-env-password-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", ARCHIVE_PASSWORD: "x", VAULTROOM_PASSWORD: "x", LEDGER_PASSWORD: "x", RECORDS_PASSWORD: "x", CATALOG_PASSWORD: "x" }); expect(env.ARCHIVE_PASSWORD).toBeUndefined(); expect(env.VAULTROOM_PASSWORD).toBeUndefined(); expect(env.LEDGER_PASSWORD).toBeUndefined(); expect(env.RECORDS_PASSWORD).toBeUndefined(); expect(env.CATALOG_PASSWORD).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_PASSWORD: "x" }).NEW_VENDOR_PASSWORD).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_PASSWORDARY: "x" }).NEW_VENDOR_PASSWORDARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", PASSWORD: "x" }).PASSWORD).toBeUndefined();
    expect(isolatedEnv({ PATH: "/usr/bin", vendor_password: "x" }).vendor_password).toBeUndefined();
    expect(isolatedEnv({ PATH: "/usr/bin", MYPASSWORD: "x" }).MYPASSWORD).toBe("x");
  });
});
