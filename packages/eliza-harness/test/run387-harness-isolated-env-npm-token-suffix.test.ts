import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-npm-token-suffix", () => {
  test("harness-isolated-env-npm-token-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", PACKAGEDEPOT_NPM_TOKEN: "x", BUNDLERACK_NPM_TOKEN: "x", MODULECRATE_NPM_TOKEN: "x", PARCELSHELF_NPM_TOKEN: "x", DELIVERYLEDGER_NPM_TOKEN: "x" }); expect(env.PACKAGEDEPOT_NPM_TOKEN).toBeUndefined(); expect(env.BUNDLERACK_NPM_TOKEN).toBeUndefined(); expect(env.MODULECRATE_NPM_TOKEN).toBeUndefined(); expect(env.PARCELSHELF_NPM_TOKEN).toBeUndefined(); expect(env.DELIVERYLEDGER_NPM_TOKEN).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_NPM_TOKEN: "x" }).NEW_VENDOR_NPM_TOKEN).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_NPM_TOKENARY: "x" }).NEW_VENDOR_NPM_TOKENARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", NPM_TOKEN: "x" }).NPM_TOKEN).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_npm_token: "x" }).vendor_npm_token).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYNPM_TOKEN: "x" }).MYNPM_TOKEN).toBe("x");
  });
});
