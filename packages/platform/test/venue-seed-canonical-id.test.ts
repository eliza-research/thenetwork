import { describe, expect, test } from "vitest";
import { currentVenueCatalog, remainingVenueSeeds } from "../src/venue-store.ts";
import type { VenueRecord } from "../../core/src/index.ts";

const venue = (id: string, status = "active"): VenueRecord =>
  ({ id, status }) as unknown as VenueRecord;

describe("venue seed canonical ids", () => {
  test("a stored venue shadows its seed under a capitalised or padded id", () => {
    const remaining = remainingVenueSeeds([venue(" Venue-One ", "closed_permanent")], [venue("venue-one"), venue("VENUE-TWO"), venue("venue-two")]);
    expect(remaining.map((v) => v.id)).toEqual(["VENUE-TWO"]);
  });

  test("distinct ids still seed and exact duplicates still collapse", () => {
    expect(remainingVenueSeeds([], [venue("s1"), venue("s1"), venue("s2")]).map((v) => v.id)).toEqual(["s1", "s2"]);
    const catalog = currentVenueCatalog([venue("V1"), venue("v1"), venue("v2")], [], 1000);
    expect(catalog.map((v) => v.id)).toEqual(["V1", "v2"]);
  });
});
