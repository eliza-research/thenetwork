import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-mail-password-suffix", () => {
  test("harness-isolated-env-mail-password-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", ENVELOPEGATE_MAIL_PASSWORD: "x", POSTAGEDESK_MAIL_PASSWORD: "x", COURIERARCH_MAIL_PASSWORD: "x", DISPATCHVAULT_MAIL_PASSWORD: "x", MAILSACKLEDGER_MAIL_PASSWORD: "x" }); expect(env.ENVELOPEGATE_MAIL_PASSWORD).toBeUndefined(); expect(env.POSTAGEDESK_MAIL_PASSWORD).toBeUndefined(); expect(env.COURIERARCH_MAIL_PASSWORD).toBeUndefined(); expect(env.DISPATCHVAULT_MAIL_PASSWORD).toBeUndefined(); expect(env.MAILSACKLEDGER_MAIL_PASSWORD).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_MAIL_PASSWORD: "x" }).NEW_VENDOR_MAIL_PASSWORD).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_MAIL_PASSWORDARY: "x" }).NEW_VENDOR_MAIL_PASSWORDARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", MAIL_PASSWORD: "x" }).MAIL_PASSWORD).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_mail_password: "x" }).vendor_mail_password).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYMAIL_PASSWORD: "x" }).MYMAIL_PASSWORD).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", MAIL_PASSWORDS: "x" }).MAIL_PASSWORDS).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MAIL_PASSWORD_OLD: "x" }).MAIL_PASSWORD_OLD).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MAIL_PASSWORD_PREV: "x" }).MAIL_PASSWORD_PREV).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MAIL_VENDOR_PASSWORD: "x" }).MAIL_VENDOR_PASSWORD).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MAIL_PASSWORD_FILE: "x" }).MAIL_PASSWORD_FILE).toBe("x");
  });
});
