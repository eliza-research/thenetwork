import { describe, expect, test } from "vitest";
import { lastEvents, resolveConsent, type ConsentEvent } from "../src/consent.ts";
const ev = (over: Partial<ConsentEvent>): ConsentEvent => ({
  e164: "+12125550101", app: null, state: "opted_out", source: "keyword:stop", at: 100, ...over,
});
describe("lastEvents phone format", () => {
  test("a formatted lookup still finds the opt-out", () => {
    expect(resolveConsent(lastEvents([ev({})], "+1 (212) 555-0101", "slop"))).toBe("opted_out");
    expect(resolveConsent(lastEvents([ev({})], "212-555-0101", "slop"))).toBe("opted_out");
    expect(resolveConsent(lastEvents([ev({ e164: "(212) 555-0101" })], "+12125550101", "slop"))).toBe("opted_out");
  });
  test("a different number still finds nothing", () => {
    expect(resolveConsent(lastEvents([ev({})], "+1 (212) 555-0102", "slop"))).toBeUndefined();
    expect(resolveConsent(lastEvents([ev({})], "+12125550101", "slop"))).toBe("opted_out");
  });
});
