import { describe, expect, test } from "vitest";
import { VenueManager } from "../src/venue-manager.ts";

describe("network-venue-organic-slug-collision", () => {
  test("network-venue-organic-slug-collision", () => {
    const manager = new VenueManager({ seedVenues: [] }); expect(() => manager.recordOrganicMention("nyc", "   ", "Astoria")).toThrow(); expect(() => manager.recordOrganicMention("nyc", "北京咖啡馆", "Astoria")).toThrow();
    const v = manager.recordOrganicMention("nyc", "Blue Bottle", "Astoria"); expect(v.id).toBe("org-nyc-blue-bottle"); expect(manager.recordOrganicMention("nyc", "Blue Bottle", "Astoria").id).toBe(v.id);
  });
});
