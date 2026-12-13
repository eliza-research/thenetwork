import { describe, expect, it } from "vitest";
import { formatCrowdExpectation, formatTopOneVenueSuggestion } from "../src/smsCopy.ts";

describe("SMS copy blank-after-clean slots", () => {
  it("does not print an empty partner, why, or brand", () => {
    const text = formatTopOneVenueSuggestion("Cafe", "Greenpoint", "Saturday", { partner: "???", why: "???" });
    expect(text).not.toContain("meet  ");
    expect(text).not.toContain("()");
    expect(formatCrowdExpectation("network_curated", { brandName: "???" })).toContain("small the Network meetup");
    expect(formatTopOneVenueSuggestion("Cafe", "Greenpoint", "Saturday", { partner: "Sam", why: "quiet" })).toContain("meet Sam");
  });
});
