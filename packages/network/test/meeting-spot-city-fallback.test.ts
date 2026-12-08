// spec/venueSelection.md
import { describe, expect, test } from "vitest";
import { ALL_SEED_VENUES } from "@thenetwork/core";
import { meetingSpot } from "../src/index.ts";

const chicagoVenues = ALL_SEED_VENUES.filter((v) => v.city === "chicago");
const chicagoIds = new Set(chicagoVenues.map((v) => v.id));

describe("meetingSpot city fallback", () => {
  test("excluding every Chicago venue still picks Chicago", () => {
    const result = meetingSpot(["West Loop", "River North"], "social", ["coffee"], false, "chicago", {
      venues: ALL_SEED_VENUES,
      excludeIds: chicagoIds,
    });
    expect(chicagoIds.has(result.venue.id)).toBe(true);
  });

  test("does not return an over-budget venue from the same-city relax retry", () => {
    const overBudget = chicagoVenues.filter((v) => v.priceTier > 1);
    expect(overBudget.length).toBeGreaterThan(0);
    const result = meetingSpot(["West Loop", "River North"], "social", ["coffee"], false, "chicago", {
      venues: overBudget,
      maxBudgetTier: 1,
    });
    expect(overBudget.some((v) => v.id === result.venue.id)).toBe(false);
    const picked = chicagoVenues.find((v) => v.id === result.venue.id);
    if (picked) expect(picked.priceTier).toBeLessThanOrEqual(1);
  });

  test("empty venues list for Chicago falls back to Chicago seed venues", () => {
    const result = meetingSpot(["West Loop", "River North"], "social", ["coffee"], false, "chicago", {
      venues: [],
    });
    expect(chicagoIds.has(result.venue.id)).toBe(true);
  });
});
