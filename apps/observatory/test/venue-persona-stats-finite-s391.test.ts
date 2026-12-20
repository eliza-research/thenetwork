import { describe, expect, test } from "vitest";
import { obsVenueFromRow } from "../src/sources/real.ts";

const row = (persona_stats: unknown) => ({
  id: "v1", city: "sf", neighborhood: "", name: "Venue", address: "", lat: 37.7, lon: -122.4,
  category: "bar", price_tier: 2, status: "active", group_score: 70, love_score: 70,
  visit_count: 0, overall_likes: 0, overall_dislikes: 0, closure_reports: 0, persona_stats,
});

describe("venue persona stats", () => {
  test("only a positive finite alpha/beta prior is kept", () => {
    const v = obsVenueFromRow(row({
      good: { alpha: 2, beta: 3 },
      nan: { alpha: Number.NaN, beta: 1 },
      inf: { alpha: 1, beta: Number.POSITIVE_INFINITY },
      zero: { alpha: 0, beta: 1 },
      neg: { alpha: -1, beta: 2 },
    }));
    expect(v.personaStats).toEqual({ good: { alpha: 2, beta: 3 } });
  });
});
