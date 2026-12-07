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

  test("empty venues list for Chicago falls back to Chicago seed venues", () => {
    const result = meetingSpot(["West Loop", "River North"], "social", ["coffee"], false, "chicago", {
      venues: [],
    });
    expect(chicagoIds.has(result.venue.id)).toBe(true);
  });
});
