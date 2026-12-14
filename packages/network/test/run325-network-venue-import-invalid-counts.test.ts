import { describe, expect, test } from "vitest";
import { VenueManager } from "../src/venue-manager.ts";

describe("network-venue-import-invalid-counts", () => {
  test("network-venue-import-invalid-counts", () => {
    const manager = new VenueManager({ seedVenues: [] }); manager.importState({ venues: [], visited: [], rejected: [], externalFetchCount: -5, openCheckCount: NaN, customCatalog: true }); expect(manager.stats()).toEqual({ totalVenues: 0, externalFetches: 0, openChecks: 0 });
    manager.importState({ venues: [], visited: [], rejected: [], externalFetchCount: 7, openCheckCount: 3, customCatalog: true }); expect(manager.stats().externalFetches).toBe(7);
  });
});
