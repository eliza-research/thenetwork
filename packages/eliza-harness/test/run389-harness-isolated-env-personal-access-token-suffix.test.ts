import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-personal-access-token-suffix", () => {
  test("harness-isolated-env-personal-access-token-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", POCKETLANTERN_PERSONAL_ACCESS_TOKEN: "x", WALLETLEDGER_PERSONAL_ACCESS_TOKEN: "x", SATCHELTOKEN_PERSONAL_ACCESS_TOKEN: "x", PURSECOMPASS_PERSONAL_ACCESS_TOKEN: "x", KNAPSACKSEAL_PERSONAL_ACCESS_TOKEN: "x" }); expect(env.POCKETLANTERN_PERSONAL_ACCESS_TOKEN).toBeUndefined(); expect(env.WALLETLEDGER_PERSONAL_ACCESS_TOKEN).toBeUndefined(); expect(env.SATCHELTOKEN_PERSONAL_ACCESS_TOKEN).toBeUndefined(); expect(env.PURSECOMPASS_PERSONAL_ACCESS_TOKEN).toBeUndefined(); expect(env.KNAPSACKSEAL_PERSONAL_ACCESS_TOKEN).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_PERSONAL_ACCESS_TOKEN: "x" }).NEW_VENDOR_PERSONAL_ACCESS_TOKEN).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_PERSONAL_ACCESS_TOKENARY: "x" }).NEW_VENDOR_PERSONAL_ACCESS_TOKENARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", PERSONAL_ACCESS_TOKEN: "x" }).PERSONAL_ACCESS_TOKEN).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_personal_access_token: "x" }).vendor_personal_access_token).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYPERSONAL_ACCESS_TOKEN: "x" }).MYPERSONAL_ACCESS_TOKEN).toBe("x");
  });
});
