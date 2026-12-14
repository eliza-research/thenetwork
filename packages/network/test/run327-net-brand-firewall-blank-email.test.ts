import { describe, expect, test } from "vitest";
import { assertBrandSenderFirewall, DEFAULT_BRAND_SENDER_POOLS } from "../src/transport/router.ts";

describe("net-brand-firewall-blank-email", () => {
  test("net-brand-firewall-blank-email", () => {
    const pools = structuredClone(DEFAULT_BRAND_SENDER_POOLS); pools.ntwrk.emailFrom = ""; pools.slop.emailFrom = "  "; expect(() => assertBrandSenderFirewall(pools)).not.toThrow();
    const pools2 = structuredClone(DEFAULT_BRAND_SENDER_POOLS); pools2.slop.emailFrom = pools2.ntwrk.emailFrom; expect(() => assertBrandSenderFirewall(pools2)).toThrow();
  });
});
