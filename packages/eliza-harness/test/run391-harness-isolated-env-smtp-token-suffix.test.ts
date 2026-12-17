import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-smtp-token-suffix", () => {
  test("harness-isolated-env-smtp-token-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", POSTHORNGATE_SMTP_TOKEN: "x", MAILCOACHYARD_SMTP_TOKEN: "x", LETTERBARN_SMTP_TOKEN: "x", PARCELQUAY_SMTP_TOKEN: "x", STAMPDEPOT_SMTP_TOKEN: "x" }); expect(env.POSTHORNGATE_SMTP_TOKEN).toBeUndefined(); expect(env.MAILCOACHYARD_SMTP_TOKEN).toBeUndefined(); expect(env.LETTERBARN_SMTP_TOKEN).toBeUndefined(); expect(env.PARCELQUAY_SMTP_TOKEN).toBeUndefined(); expect(env.STAMPDEPOT_SMTP_TOKEN).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_SMTP_TOKEN: "x" }).NEW_VENDOR_SMTP_TOKEN).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_SMTP_TOKENARY: "x" }).NEW_VENDOR_SMTP_TOKENARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", SMTP_TOKEN: "x" }).SMTP_TOKEN).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_smtp_token: "x" }).vendor_smtp_token).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYSMTP_TOKEN: "x" }).MYSMTP_TOKEN).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", SMTP_TOKENS: "x" }).SMTP_TOKENS).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", SMTP_TOKEN_OLD: "x" }).SMTP_TOKEN_OLD).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", SMTP_TOKEN_PREV: "x" }).SMTP_TOKEN_PREV).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", SMTP_VENDOR_TOKEN: "x" }).SMTP_VENDOR_TOKEN).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", SMTP_TOKEN_FILE: "x" }).SMTP_TOKEN_FILE).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", SMTP_TOKEN_NEW: "x" }).SMTP_TOKEN_NEW).toBeUndefined();
    expect(isolatedEnv({ PATH: "/usr/bin", SMTP_TOKEN_CURRENT: "x" }).SMTP_TOKEN_CURRENT).toBeUndefined();
    expect(isolatedEnv({ PATH: "/usr/bin", SMTP_TOKEN_PRIMARY: "x" }).SMTP_TOKEN_PRIMARY).toBeUndefined();
    expect(isolatedEnv({ PATH: "/usr/bin", SMTP_TOKEN_ACTIVE: "x" }).SMTP_TOKEN_ACTIVE).toBeUndefined();
  });
});
