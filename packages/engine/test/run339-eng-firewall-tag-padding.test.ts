import { describe, expect, test } from "vitest";
import { isBusinessFirewallBlockedTag } from "../src/packs/business/schema.ts";

describe("eng-firewall-tag-padding", () => {
  test("eng-firewall-tag-padding", () => {
    expect(isBusinessFirewallBlockedTag(" age:30")).toBe(true);
    expect(isBusinessFirewallBlockedTag("  peon:proxy:zip")).toBe(true);
    expect(isBusinessFirewallBlockedTag("peon:family:tech")).toBe(false);
    expect(isBusinessFirewallBlockedTag("\u200bage:30")).toBe(true); expect(isBusinessFirewallBlockedTag("\ufeff peon:proxy:zip")).toBe(true);
  });
});
