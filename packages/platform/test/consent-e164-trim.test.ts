import { describe, expect, test } from "vitest";
import { lastEvents, resolveConsent, type ConsentEvent } from "../src/consent.ts";
const ev = (over: Partial<ConsentEvent>): ConsentEvent => ({
  e164: "+15551234567", app: null, state: "opted_out", source: "keyword:stop", at: 100, ...over,
});
describe("lastEvents e164 trimming", () => {
  test("padded lookup still finds the opt-out", () => {
    expect(resolveConsent(lastEvents([ev({})], " +15551234567 ", "love"))).toBe("opted_out");
    expect(resolveConsent(lastEvents([ev({ e164: " +15551234567 " })], "+15551234567", "love"))).toBe("opted_out");
    expect(resolveConsent(lastEvents([ev({})], "+15550000000", "love"))).toBeUndefined();
  });
});
