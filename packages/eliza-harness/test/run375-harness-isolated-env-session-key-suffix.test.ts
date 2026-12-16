import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-session-key-suffix", () => {
  test("harness-isolated-env-session-key-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", ARCHIVE_SESSION_KEY: "x", VAULTROOM_SESSION_KEY: "x", LEDGER_SESSION_KEY: "x", RECORDS_SESSION_KEY: "x", CATALOG_SESSION_KEY: "x" }); expect(env.ARCHIVE_SESSION_KEY).toBeUndefined(); expect(env.VAULTROOM_SESSION_KEY).toBeUndefined(); expect(env.LEDGER_SESSION_KEY).toBeUndefined(); expect(env.RECORDS_SESSION_KEY).toBeUndefined(); expect(env.CATALOG_SESSION_KEY).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_SESSION_KEY: "x" }).NEW_VENDOR_SESSION_KEY).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_SESSION_KEYARY: "x" }).NEW_VENDOR_SESSION_KEYARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", SESSION_KEY: "x" }).SESSION_KEY).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_session_key: "x" }).vendor_session_key).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYSESSION_KEY: "x" }).MYSESSION_KEY).toBe("x");
  });
});
