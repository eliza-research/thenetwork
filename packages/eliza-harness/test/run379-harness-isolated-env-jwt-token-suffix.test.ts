import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-jwt-token-suffix", () => {
  test("harness-isolated-env-jwt-token-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", WAXSEALED_JWT_TOKEN: "x", SCROLLCASE_JWT_TOKEN: "x", PARCHMENTROLL_JWT_TOKEN: "x", INKSTAMP_JWT_TOKEN: "x", QUILLPEN_JWT_TOKEN: "x" }); expect(env.WAXSEALED_JWT_TOKEN).toBeUndefined(); expect(env.SCROLLCASE_JWT_TOKEN).toBeUndefined(); expect(env.PARCHMENTROLL_JWT_TOKEN).toBeUndefined(); expect(env.INKSTAMP_JWT_TOKEN).toBeUndefined(); expect(env.QUILLPEN_JWT_TOKEN).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_JWT_TOKEN: "x" }).NEW_VENDOR_JWT_TOKEN).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_JWT_TOKENARY: "x" }).NEW_VENDOR_JWT_TOKENARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", JWT_TOKEN: "x" }).JWT_TOKEN).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_jwt_token: "x" }).vendor_jwt_token).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYJWT_TOKEN: "x" }).MYJWT_TOKEN).toBe("x");
  });
});
