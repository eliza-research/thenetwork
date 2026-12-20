import { describe, expect, test } from "vitest";
import { obsVenueFromRow } from "../src/sources/real.ts";

const row = (price_tier: unknown) => ({
  id: "v1", city: "sf", neighborhood: "", name: "Venue", address: "", lat: 37.7, lon: -122.4,
  category: "bar", price_tier, status: "active", group_score: 70, love_score: 70,
  visit_count: 0, overall_likes: 0, overall_dislikes: 0, closure_reports: 0,
});

describe("venue price tier", () => {
  test("only a whole tier 0-4 is kept; anything else reads as the default tier", () => {
    for (const bad of ["", "abc", 99, -1, 2.5, true, null, undefined, Number.NaN]) {
      expect(obsVenueFromRow(row(bad)).priceTier).toBe(2);
    }
    expect(obsVenueFromRow(row(0)).priceTier).toBe(0);
    expect(obsVenueFromRow(row(4)).priceTier).toBe(4);
    expect(obsVenueFromRow(row("3")).priceTier).toBe(3);
  });
});
