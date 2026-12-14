import { describe, expect, test } from "vitest";
import { VenueManager } from "../src/venue-manager.ts";

describe("network-venue-clone-proto-prior", () => {
  test("network-venue-clone-proto-prior", () => {
    const manager = new VenueManager({ seedVenues: [] }); const venue = { id: "v1", name: "Cafe", city: "nyc", neighborhood: "Astoria", address: "1 Main", lat: 40.7, lng: -73.9, category: "coffee_shop", public: true, status: "active", priceTier: 1, hours: [], source: "listing", lastVerifiedAt: 1, closureReports: 0, personaPriors: JSON.parse("{\"__proto__\":{\"alpha\":2,\"beta\":3}}") } as never; expect(manager.upsertVenue(venue)).toBe(true); const got = manager.getVenue("v1")!; expect(Object.hasOwn(got.personaPriors, "__proto__")).toBe(true); expect(got.personaPriors["__proto__"]).toEqual({ alpha: 2, beta: 3 });
    expect(Object.getPrototypeOf(got.personaPriors)).toBe(Object.prototype);
  });
});
