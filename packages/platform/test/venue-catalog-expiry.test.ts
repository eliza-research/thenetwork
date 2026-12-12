import { describe, expect, test } from "vitest";
import type { VenueRecord } from "../../core/src/index.ts";
import { currentVenueCatalog } from "../src/venue-store.ts";

const venue = (id: string, geoExpiresAt?: number): VenueRecord =>
  ({ id, status: "active", ...(geoExpiresAt !== undefined ? { geoExpiresAt } : {}) }) as unknown as VenueRecord;

describe("currentVenueCatalog expiry", () => {
  test("a non-finite clock does not empty the catalog into the seed fallback", () => {
    const stored = [venue("geo", 2000)];
    expect(currentVenueCatalog(stored, [venue("seed")], Number.NaN).map(v => v.id)).toEqual(["geo"]);
  });
  test("an infinite geo expiry is not immortal", () => {
    const stored = [venue("inf", Number.POSITIVE_INFINITY), venue("plain")];
    expect(currentVenueCatalog(stored, [venue("seed")], 1000).map(v => v.id)).toEqual(["plain"]);
  });
  test("ordinary expiry still applies", () => {
    expect(currentVenueCatalog([venue("geo", 2000)], [venue("seed")], 3000).map(v => v.id)).toEqual(["seed"]);
    expect(currentVenueCatalog([venue("geo", 2000)], [venue("seed")], 1000).map(v => v.id)).toEqual(["geo"]);
  });
});
