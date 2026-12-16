import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-bearer-token-suffix", () => {
  test("harness-isolated-env-bearer-token-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", WILLOWBRANCH_BEARER_TOKEN: "x", FERNLEAF_BEARER_TOKEN: "x", MOSSBED_BEARER_TOKEN: "x", BRIARPATCH_BEARER_TOKEN: "x", THICKET_BEARER_TOKEN: "x" }); expect(env.WILLOWBRANCH_BEARER_TOKEN).toBeUndefined(); expect(env.FERNLEAF_BEARER_TOKEN).toBeUndefined(); expect(env.MOSSBED_BEARER_TOKEN).toBeUndefined(); expect(env.BRIARPATCH_BEARER_TOKEN).toBeUndefined(); expect(env.THICKET_BEARER_TOKEN).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_BEARER_TOKEN: "x" }).NEW_VENDOR_BEARER_TOKEN).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_BEARER_TOKENARY: "x" }).NEW_VENDOR_BEARER_TOKENARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", BEARER_TOKEN: "x" }).BEARER_TOKEN).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_bearer_token: "x" }).vendor_bearer_token).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYBEARER_TOKEN: "x" }).MYBEARER_TOKEN).toBe("x");
  });
});
