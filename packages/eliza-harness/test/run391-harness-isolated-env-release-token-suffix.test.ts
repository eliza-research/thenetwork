import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-release-token-suffix", () => {
  test("harness-isolated-env-release-token-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", VERSIONGATE_RELEASE_TOKEN: "x", EDITIONDESK_RELEASE_TOKEN: "x", PRINTINGARCH_RELEASE_TOKEN: "x", PUBLISHVAULT_RELEASE_TOKEN: "x", ISSUELEDGER_RELEASE_TOKEN: "x" }); expect(env.VERSIONGATE_RELEASE_TOKEN).toBeUndefined(); expect(env.EDITIONDESK_RELEASE_TOKEN).toBeUndefined(); expect(env.PRINTINGARCH_RELEASE_TOKEN).toBeUndefined(); expect(env.PUBLISHVAULT_RELEASE_TOKEN).toBeUndefined(); expect(env.ISSUELEDGER_RELEASE_TOKEN).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_RELEASE_TOKEN: "x" }).NEW_VENDOR_RELEASE_TOKEN).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_RELEASE_TOKENARY: "x" }).NEW_VENDOR_RELEASE_TOKENARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", RELEASE_TOKEN: "x" }).RELEASE_TOKEN).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_release_token: "x" }).vendor_release_token).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYRELEASE_TOKEN: "x" }).MYRELEASE_TOKEN).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", RELEASE_TOKENS: "x" }).RELEASE_TOKENS).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", RELEASE_TOKEN_OLD: "x" }).RELEASE_TOKEN_OLD).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", RELEASE_TOKEN_PREV: "x" }).RELEASE_TOKEN_PREV).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", RELEASE_VENDOR_TOKEN: "x" }).RELEASE_VENDOR_TOKEN).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", RELEASE_TOKEN_FILE: "x" }).RELEASE_TOKEN_FILE).toBe("x");
  });
});
