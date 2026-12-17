import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-registration-key-suffix", () => {
  test("harness-isolated-env-registration-key-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", GUESTBOOK_REGISTRATION_KEY: "x", LEDGERPAGE_REGISTRATION_KEY: "x", INKWELL_REGISTRATION_KEY: "x", QUILLPEN_REGISTRATION_KEY: "x", WAXSTAMP_REGISTRATION_KEY: "x" }); expect(env.GUESTBOOK_REGISTRATION_KEY).toBeUndefined(); expect(env.LEDGERPAGE_REGISTRATION_KEY).toBeUndefined(); expect(env.INKWELL_REGISTRATION_KEY).toBeUndefined(); expect(env.QUILLPEN_REGISTRATION_KEY).toBeUndefined(); expect(env.WAXSTAMP_REGISTRATION_KEY).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_REGISTRATION_KEY: "x" }).NEW_VENDOR_REGISTRATION_KEY).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_REGISTRATION_KEYARY: "x" }).NEW_VENDOR_REGISTRATION_KEYARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", REGISTRATION_KEY: "x" }).REGISTRATION_KEY).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_registration_key: "x" }).vendor_registration_key).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYREGISTRATION_KEY: "x" }).MYREGISTRATION_KEY).toBe("x");
  });
});
