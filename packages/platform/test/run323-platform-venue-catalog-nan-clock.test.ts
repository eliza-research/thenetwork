import { describe, expect, test } from "vitest";
import { currentVenueCatalog } from "../src/venue-store.ts";

describe("platform-venue-catalog-nan-clock", () => {
  test("platform-venue-catalog-nan-clock", () => {
    const stored = [{ id: "v1", status: "active", geoExpiresAt: 5000 }] as never; expect(currentVenueCatalog(stored, [], NaN).map(v => v.id)).toEqual(["v1"]);
    const stored2 = [{ id: "v1", status: "active", geoExpiresAt: 5000 }] as never; expect(currentVenueCatalog(stored2, [], 6000)).toEqual([]);
  });
});
