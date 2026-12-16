import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-private-token-suffix", () => {
  test("harness-isolated-env-private-token-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", DIARYLOCK_PRIVATE_TOKEN: "x", LETTERDRAWER_PRIVATE_TOKEN: "x", SEALEDNOTE_PRIVATE_TOKEN: "x", HIDDENPOCKET_PRIVATE_TOKEN: "x", QUIETROOM_PRIVATE_TOKEN: "x" }); expect(env.DIARYLOCK_PRIVATE_TOKEN).toBeUndefined(); expect(env.LETTERDRAWER_PRIVATE_TOKEN).toBeUndefined(); expect(env.SEALEDNOTE_PRIVATE_TOKEN).toBeUndefined(); expect(env.HIDDENPOCKET_PRIVATE_TOKEN).toBeUndefined(); expect(env.QUIETROOM_PRIVATE_TOKEN).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_PRIVATE_TOKEN: "x" }).NEW_VENDOR_PRIVATE_TOKEN).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_PRIVATE_TOKENARY: "x" }).NEW_VENDOR_PRIVATE_TOKENARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", PRIVATE_TOKEN: "x" }).PRIVATE_TOKEN).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_private_token: "x" }).vendor_private_token).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYPRIVATE_TOKEN: "x" }).MYPRIVATE_TOKEN).toBe("x");
  });
});
