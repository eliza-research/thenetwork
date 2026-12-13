import { describe, expect, test } from "vitest";
import { assertBrandSenderFirewall, DEFAULT_BRAND_SENDER_POOLS } from "../src/transport/router.ts";

describe("sender-pool firewall phone variants", () => {
  test("the same number in another format is shared, distinct pools pass", () => {
    expect(() => assertBrandSenderFirewall(DEFAULT_BRAND_SENDER_POOLS)).not.toThrow();
    const sharedPhone = {
      ...DEFAULT_BRAND_SENDER_POOLS,
      slop: { ...DEFAULT_BRAND_SENDER_POOLS.slop, phoneNumber: "+1 (212) 555-0101" },
    };
    expect(() => assertBrandSenderFirewall(sharedPhone)).toThrow(/share sender credentials/);
    const sharedCampaign = {
      ...DEFAULT_BRAND_SENDER_POOLS,
      slop: { ...DEFAULT_BRAND_SENDER_POOLS.slop, campaignId: " CMP_10DLC_NTWRK_01 " },
    };
    expect(() => assertBrandSenderFirewall(sharedCampaign)).toThrow(/share sender credentials/);
  });
});
