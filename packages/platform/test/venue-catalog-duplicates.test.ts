import { describe, expect, test } from "vitest";
import { currentVenueCatalog, remainingVenueSeeds } from "../src/venue-store.ts";
import type { VenueRecord } from "../../core/src/index.ts";

const venue = (id: string, status = "active"): VenueRecord =>
  ({ id, status }) as unknown as VenueRecord;

describe("venue catalog duplicate ids", () => {
  test("duplicated active rows collapse to one", () => {
    const catalog = currentVenueCatalog([venue("v1"), venue("v1"), venue("v2")], [], 1000);
    expect(catalog.map((v) => v.id)).toEqual(["v1", "v2"]);
  });

  test("duplicated seeds collapse and stored ids still shadow seeds", () => {
    expect(remainingVenueSeeds([], [venue("s1"), venue("s1"), venue("s2")]).map((v) => v.id)).toEqual(["s1", "s2"]);
    const catalog = currentVenueCatalog([venue("s1", "closed")], [venue("s1"), venue("s2"), venue("s2")], 1000);
    expect(catalog.map((v) => v.id)).toEqual(["s2"]);
  });
});
