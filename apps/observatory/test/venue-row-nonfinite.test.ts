import { describe, expect, test } from "vitest";
import { obsVenueFromRow } from "../src/sources/real.ts";

const row = (over: Record<string, unknown>) => ({
  id: "v1", city: "nyc", neighborhood: "SoHo", name: "Place", address: "1 Main St",
  lat: 40.72, lon: -74.0, category: "cafe", price_tier: 3, status: "active",
  yelp_rating: 4.5, yelp_review_count: 120, group_score: 80, date_score: 75,
  visit_count: 9, overall_likes: 20, overall_dislikes: 2, closure_reports: 1,
  ...over,
});

describe("obsVenueFromRow unreadable numbers", () => {
  test("non-finite and impossible values fall back or clamp", () => {
    const v = obsVenueFromRow(row({
      lat: "north", lon: Number.POSITIVE_INFINITY, price_tier: "expensive",
      yelp_rating: "great", yelp_review_count: -3, group_score: Number.NaN,
      date_score: 150, visit_count: -2, overall_likes: 3.9,
      overall_dislikes: "many", closure_reports: -1,
      persona_stats: { cafe: { alpha: Number.NaN, beta: 2 }, bar: { alpha: 3, beta: 1 } },
    }));
    expect(v.lat).toBe(0);
    expect(v.lng).toBe(0);
    expect(v.priceTier).toBe(2);
    expect(v.yelpRating).toBeUndefined();
    expect(v.yelpReviewCount).toBe(0);
    expect(v.groupScore).toBe(70);
    expect(v.dateScore).toBe(100);
    expect(v.visitCount).toBe(0);
    expect(v.overallLikes).toBe(3);
    expect(v.overallDislikes).toBe(0);
    expect(v.closureReports).toBe(0);
    expect(v.personaStats).toEqual({ bar: { alpha: 3, beta: 1 } });
  });

  test("ordinary row values are preserved", () => {
    const v = obsVenueFromRow(row({}));
    expect(v.lat).toBe(40.72);
    expect(v.lng).toBe(-74.0);
    expect(v.priceTier).toBe(3);
    expect(v.yelpRating).toBe(4.5);
    expect(v.yelpReviewCount).toBe(120);
    expect(v.groupScore).toBe(80);
    expect(v.visitCount).toBe(9);
  });
});
