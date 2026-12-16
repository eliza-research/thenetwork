import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-secret-key-suffix", () => {
  test("harness-isolated-env-secret-key-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", PLANETARIUM_SECRET_KEY: "x", STARGAZER_SECRET_KEY: "x", ORBITAL_SECRET_KEY: "x", TELESCOPE_SECRET_KEY: "x", COMET_SECRET_KEY: "x" }); expect(env.PLANETARIUM_SECRET_KEY).toBeUndefined(); expect(env.STARGAZER_SECRET_KEY).toBeUndefined(); expect(env.ORBITAL_SECRET_KEY).toBeUndefined(); expect(env.TELESCOPE_SECRET_KEY).toBeUndefined(); expect(env.COMET_SECRET_KEY).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_SECRET_KEY: "x" }).NEW_VENDOR_SECRET_KEY).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_SECRET_KEYARY: "x" }).NEW_VENDOR_SECRET_KEYARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", SECRET_KEY: "x" }).SECRET_KEY).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_secret_key: "x" }).vendor_secret_key).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYSECRET_KEY: "x" }).MYSECRET_KEY).toBe("x");
  });
});
