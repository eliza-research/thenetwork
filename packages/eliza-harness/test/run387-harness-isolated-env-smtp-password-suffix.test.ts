import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-smtp-password-suffix", () => {
  test("harness-isolated-env-smtp-password-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", POSTOFFICEBOX_SMTP_PASSWORD: "x", MAILROOMLEDGER_SMTP_PASSWORD: "x", LETTERPRESS_SMTP_PASSWORD: "x", STAMPALBUM_SMTP_PASSWORD: "x", PARCELCOUNTER_SMTP_PASSWORD: "x" }); expect(env.POSTOFFICEBOX_SMTP_PASSWORD).toBeUndefined(); expect(env.MAILROOMLEDGER_SMTP_PASSWORD).toBeUndefined(); expect(env.LETTERPRESS_SMTP_PASSWORD).toBeUndefined(); expect(env.STAMPALBUM_SMTP_PASSWORD).toBeUndefined(); expect(env.PARCELCOUNTER_SMTP_PASSWORD).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_SMTP_PASSWORD: "x" }).NEW_VENDOR_SMTP_PASSWORD).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_SMTP_PASSWORDARY: "x" }).NEW_VENDOR_SMTP_PASSWORDARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", SMTP_PASSWORD: "x" }).SMTP_PASSWORD).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_smtp_password: "x" }).vendor_smtp_password).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYSMTP_PASSWORD: "x" }).MYSMTP_PASSWORD).toBe("x");
  });
});
