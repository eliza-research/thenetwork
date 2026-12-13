import { describe, expect, it } from "vitest";
import { copy, formatSilentPartnerVenueSwap } from "../src/copy.ts";

describe("venue swap whitespace", () => {
  it("blank venue/area/when fall back or are omitted", () => {
    expect(copy.venueSwapProposed("  ", " ")).toBe("No problem — how about the other spot instead? Still works for you?");
    expect(formatSilentPartnerVenueSwap("  ", " ")).toContain("Quick tweak for your meetup: let's do the other spot instead.");
  });
  it("controls: real values are unchanged", () => {
    expect(copy.venueSwapProposed("Blue Bottle", "SoHo")).toBe("No problem — how about Blue Bottle in SoHo instead? Still works for you?");
    expect(formatSilentPartnerVenueSwap("Thursday", "Blue Bottle", { area: "SoHo" })).toContain("let's do Blue Bottle (SoHo) instead.");
  });
});
