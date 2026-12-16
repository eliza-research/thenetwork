import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-invite-token-suffix", () => {
  test("harness-isolated-env-invite-token-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", RSVPCARD_INVITE_TOKEN: "x", GUESTLIST_INVITE_TOKEN: "x", WELCOMEMAT_INVITE_TOKEN: "x", OPENHOUSE_INVITE_TOKEN: "x", PARTYFAVOR_INVITE_TOKEN: "x" }); expect(env.RSVPCARD_INVITE_TOKEN).toBeUndefined(); expect(env.GUESTLIST_INVITE_TOKEN).toBeUndefined(); expect(env.WELCOMEMAT_INVITE_TOKEN).toBeUndefined(); expect(env.OPENHOUSE_INVITE_TOKEN).toBeUndefined(); expect(env.PARTYFAVOR_INVITE_TOKEN).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_INVITE_TOKEN: "x" }).NEW_VENDOR_INVITE_TOKEN).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_INVITE_TOKENARY: "x" }).NEW_VENDOR_INVITE_TOKENARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", INVITE_TOKEN: "x" }).INVITE_TOKEN).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_invite_token: "x" }).vendor_invite_token).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYINVITE_TOKEN: "x" }).MYINVITE_TOKEN).toBe("x");
  });
});
