import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-token-suffix", () => {
  test("harness-isolated-env-token-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", PLANETARIUM_TOKEN: "x", STARGAZER_TOKEN: "x", ORBITAL_TOKEN: "x", TELESCOPE_TOKEN: "x", COMET_TOKEN: "x" }); expect(env.PLANETARIUM_TOKEN).toBeUndefined(); expect(env.STARGAZER_TOKEN).toBeUndefined(); expect(env.ORBITAL_TOKEN).toBeUndefined(); expect(env.TELESCOPE_TOKEN).toBeUndefined(); expect(env.COMET_TOKEN).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_TOKEN: "x" }).NEW_VENDOR_TOKEN).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_TOKENARY: "x" }).NEW_VENDOR_TOKENARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", TOKEN: "x" }).TOKEN).toBeUndefined();
    expect(isolatedEnv({ PATH: "/usr/bin", vendor_token: "x" }).vendor_token).toBeUndefined();
    expect(isolatedEnv({ PATH: "/usr/bin", MYTOKEN: "x" }).MYTOKEN).toBe("x");
  });
});
