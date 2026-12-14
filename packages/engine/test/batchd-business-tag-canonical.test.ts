import { describe, expect, test } from "vitest";
import { hasBusinessTagPrefix, isBusinessFirewallBlockedTag, isBusinessProxyTag, isBusinessTagExact, stripBusinessTag } from "../src/packs/business/schema.ts";

describe("business tag canonical prefix", () => {
  test("case and padding do not drop the tag, value case is kept", () => {
    expect(stripBusinessTag(" Peon:Openings:2 ", "openings")).toBe("2");
    expect(stripBusinessTag("BUSINESS:TZ:America/New_York", "timezone")).toBe("America/New_York");
    expect(isBusinessTagExact("PEON:verified", "verified")).toBe(true);
    expect(hasBusinessTagPrefix("Peon:Entity:job", "entity")).toBe(true);
    expect(isBusinessProxyTag("PEON:PROXY:zip:10001")).toBe(true);
  });
  test("padded protected tags are still firewall-blocked", () => {
    expect(isBusinessFirewallBlockedTag(" age:30")).toBe(true);
    expect(isBusinessFirewallBlockedTag(" ethnicity:example ")).toBe(true);
    expect(isBusinessFirewallBlockedTag("Age:30")).toBe(true);
    expect(isBusinessFirewallBlockedTag(" peon:openings:2")).toBe(false);
  });
  test("other tags still do not match", () => {
    expect(stripBusinessTag("peon:openingsx:2", "openings")).toBeUndefined();
    expect(isBusinessTagExact("peon:verifiedx", "verified")).toBe(false);
  });
});
