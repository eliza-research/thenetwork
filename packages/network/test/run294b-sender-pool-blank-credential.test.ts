import { describe, expect, test } from "vitest";
import { assertBrandSenderFirewall, DEFAULT_BRAND_SENDER_POOLS } from "../src/transport/router.ts";

describe("sender-pool firewall blank credential", () => {
  test("a single blank credential fails closed, complete pools pass", () => {
    expect(() => assertBrandSenderFirewall(DEFAULT_BRAND_SENDER_POOLS)).not.toThrow();
    for (const field of ["phoneNumber", "campaignId", "rcsAgentId", "whatsappSenderId", "emailFrom"] as const) {
      const pools = {
        ...DEFAULT_BRAND_SENDER_POOLS,
        slop: { ...DEFAULT_BRAND_SENDER_POOLS.slop, [field]: "  " },
      };
      expect(() => assertBrandSenderFirewall(pools)).toThrow(/blank sender credential/);
    }
  });
});
