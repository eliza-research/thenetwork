import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-session-secret-suffix", () => {
  test("harness-isolated-env-session-secret-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", VELVETROPE_SESSION_SECRET: "x", GUESTBOOK_SESSION_SECRET: "x", COATCHECK_SESSION_SECRET: "x", LOBBYLAMP_SESSION_SECRET: "x", DOORMAN_SESSION_SECRET: "x" }); expect(env.VELVETROPE_SESSION_SECRET).toBeUndefined(); expect(env.GUESTBOOK_SESSION_SECRET).toBeUndefined(); expect(env.COATCHECK_SESSION_SECRET).toBeUndefined(); expect(env.LOBBYLAMP_SESSION_SECRET).toBeUndefined(); expect(env.DOORMAN_SESSION_SECRET).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_SESSION_SECRET: "x" }).NEW_VENDOR_SESSION_SECRET).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_SESSION_SECRETARY: "x" }).NEW_VENDOR_SESSION_SECRETARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", SESSION_SECRET: "x" }).SESSION_SECRET).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_session_secret: "x" }).vendor_session_secret).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYSESSION_SECRET: "x" }).MYSESSION_SECRET).toBe("x");
  });
});
