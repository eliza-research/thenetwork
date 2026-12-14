import { describe, expect, test } from "vitest";
import { isBusinessFirewallBlockedTag } from "../src/packs/business/schema.ts";

describe("isBusinessFirewallBlockedTag separator spellings", () => {
  test("blocks protected facets however the facet words and value are joined", () => {
    expect(isBusinessFirewallBlockedTag("dating_preference:open")).toBe(true);
    expect(isBusinessFirewallBlockedTag("dating-preference:open")).toBe(true);
    expect(isBusinessFirewallBlockedTag("family-status:parent")).toBe(true);
    expect(isBusinessFirewallBlockedTag("housing type:rent")).toBe(true);
    expect(isBusinessFirewallBlockedTag("dating/open")).toBe(true);
    expect(isBusinessFirewallBlockedTag("appearance :tall")).toBe(true);
    expect(isBusinessFirewallBlockedTag("business:proxy:zip")).toBe(true);
    expect(isBusinessFirewallBlockedTag("skill:typescript")).toBe(false);
    expect(isBusinessFirewallBlockedTag("business:skill:typescript")).toBe(false);
    expect(isBusinessFirewallBlockedTag("datingapp:open")).toBe(false);
  });
});
