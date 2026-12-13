import { describe, expect, test } from "vitest";
import { DEFAULT_BRAND_SENDER_POOLS, MultiChannelTransportRouter } from "../src/transport/router.ts";

describe("sender pool copies", () => {
  test("mutating a handed-out or handed-in pool does not rewrite routing", () => {
    const pools = {
      ntwrk: { ...DEFAULT_BRAND_SENDER_POOLS.ntwrk },
      slop: { ...DEFAULT_BRAND_SENDER_POOLS.slop },
      peon: { ...DEFAULT_BRAND_SENDER_POOLS.peon },
      friends: { ...DEFAULT_BRAND_SENDER_POOLS.friends },
    };
    const router = new MultiChannelTransportRouter({
      clock: {} as never,
      consentStore: {} as never,
      leakGuard: {} as never,
      adapters: [],
      senderPools: pools,
    });
    pools.ntwrk.phoneNumber = "+19995550199";
    expect(router.getSenderPool("ntwrk").phoneNumber).toBe(DEFAULT_BRAND_SENDER_POOLS.ntwrk.phoneNumber);
    const handed = router.getSenderPool("slop");
    handed.phoneNumber = "+19995550198";
    expect(router.getSenderPool("slop").phoneNumber).toBe(DEFAULT_BRAND_SENDER_POOLS.slop.phoneNumber);
    expect(DEFAULT_BRAND_SENDER_POOLS.slop.phoneNumber).not.toBe("+19995550198");
  });
});
