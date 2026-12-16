import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-signing-secret-suffix", () => {
  test("harness-isolated-env-signing-secret-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", COPPERSEAL_SIGNING_SECRET: "x", WAXSTAMP_SIGNING_SECRET: "x", SIGNETRING_SIGNING_SECRET: "x", NOTARYDESK_SIGNING_SECRET: "x", EMBOSSER_SIGNING_SECRET: "x" }); expect(env.COPPERSEAL_SIGNING_SECRET).toBeUndefined(); expect(env.WAXSTAMP_SIGNING_SECRET).toBeUndefined(); expect(env.SIGNETRING_SIGNING_SECRET).toBeUndefined(); expect(env.NOTARYDESK_SIGNING_SECRET).toBeUndefined(); expect(env.EMBOSSER_SIGNING_SECRET).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_SIGNING_SECRET: "x" }).NEW_VENDOR_SIGNING_SECRET).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_SIGNING_SECRETARY: "x" }).NEW_VENDOR_SIGNING_SECRETARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", SIGNING_SECRET: "x" }).SIGNING_SECRET).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_signing_secret: "x" }).vendor_signing_secret).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYSIGNING_SECRET: "x" }).MYSIGNING_SECRET).toBe("x");
  });
});
