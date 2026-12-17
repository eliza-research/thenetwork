import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-encryption-key-underscore-suffix", () => {
  test("harness-isolated-env-encryption-key-underscore-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", SCRAMBLEDLEDGER_ENCRYPTION_KEY: "x", CODEDARCHIVE_ENCRYPTION_KEY: "x", VEILEDCIPHER_ENCRYPTION_KEY: "x", LOCKEDSCRIPT_ENCRYPTION_KEY: "x", SEALEDCIPHER_ENCRYPTION_KEY: "x" }); expect(env.SCRAMBLEDLEDGER_ENCRYPTION_KEY).toBeUndefined(); expect(env.CODEDARCHIVE_ENCRYPTION_KEY).toBeUndefined(); expect(env.VEILEDCIPHER_ENCRYPTION_KEY).toBeUndefined(); expect(env.LOCKEDSCRIPT_ENCRYPTION_KEY).toBeUndefined(); expect(env.SEALEDCIPHER_ENCRYPTION_KEY).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_ENCRYPTION_KEY: "x" }).NEW_VENDOR_ENCRYPTION_KEY).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_ENCRYPTION_KEYARY: "x" }).NEW_VENDOR_ENCRYPTION_KEYARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", ENCRYPTION_KEY: "x" }).ENCRYPTION_KEY).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_encryption_key: "x" }).vendor_encryption_key).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYENCRYPTION_KEY: "x" }).MYENCRYPTION_KEY).toBe("x");
  });
});
