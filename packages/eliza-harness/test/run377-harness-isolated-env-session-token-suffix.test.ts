import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-session-token-suffix", () => {
  test("harness-isolated-env-session-token-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", COPPERKETTLE_SESSION_TOKEN: "x", TINWHISTLE_SESSION_TOKEN: "x", BRASSBELL_SESSION_TOKEN: "x", IRONLANTERN_SESSION_TOKEN: "x", PEWTERMUG_SESSION_TOKEN: "x" }); expect(env.COPPERKETTLE_SESSION_TOKEN).toBeUndefined(); expect(env.TINWHISTLE_SESSION_TOKEN).toBeUndefined(); expect(env.BRASSBELL_SESSION_TOKEN).toBeUndefined(); expect(env.IRONLANTERN_SESSION_TOKEN).toBeUndefined(); expect(env.PEWTERMUG_SESSION_TOKEN).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_SESSION_TOKEN: "x" }).NEW_VENDOR_SESSION_TOKEN).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_SESSION_TOKENARY: "x" }).NEW_VENDOR_SESSION_TOKENARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", SESSION_TOKEN: "x" }).SESSION_TOKEN).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_session_token: "x" }).vendor_session_token).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYSESSION_TOKEN: "x" }).MYSESSION_TOKEN).toBe("x");
  });
});
