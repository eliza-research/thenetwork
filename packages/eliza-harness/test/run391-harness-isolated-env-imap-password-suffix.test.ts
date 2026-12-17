import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-imap-password-suffix", () => {
  test("harness-isolated-env-imap-password-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", INBOXGATE_IMAP_PASSWORD: "x", MAILBOXDESK_IMAP_PASSWORD: "x", LETTERARCHIVE_IMAP_PASSWORD: "x", POSTBOXVAULT_IMAP_PASSWORD: "x", MESSAGELEDGER_IMAP_PASSWORD: "x" }); expect(env.INBOXGATE_IMAP_PASSWORD).toBeUndefined(); expect(env.MAILBOXDESK_IMAP_PASSWORD).toBeUndefined(); expect(env.LETTERARCHIVE_IMAP_PASSWORD).toBeUndefined(); expect(env.POSTBOXVAULT_IMAP_PASSWORD).toBeUndefined(); expect(env.MESSAGELEDGER_IMAP_PASSWORD).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_IMAP_PASSWORD: "x" }).NEW_VENDOR_IMAP_PASSWORD).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_IMAP_PASSWORDARY: "x" }).NEW_VENDOR_IMAP_PASSWORDARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", IMAP_PASSWORD: "x" }).IMAP_PASSWORD).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_imap_password: "x" }).vendor_imap_password).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYIMAP_PASSWORD: "x" }).MYIMAP_PASSWORD).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", IMAP_PASSWORDS: "x" }).IMAP_PASSWORDS).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", IMAP_PASSWORD_OLD: "x" }).IMAP_PASSWORD_OLD).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", IMAP_PASSWORD_PREV: "x" }).IMAP_PASSWORD_PREV).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", IMAP_VENDOR_PASSWORD: "x" }).IMAP_VENDOR_PASSWORD).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", IMAP_PASSWORD_FILE: "x" }).IMAP_PASSWORD_FILE).toBe("x");
  });
});
