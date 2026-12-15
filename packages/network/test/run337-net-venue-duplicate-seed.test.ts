import { describe, expect, test } from "vitest";
import { VenueManager } from "../src/venue-manager.ts";

describe("net-venue-duplicate-seed", () => {
  test("net-venue-duplicate-seed", () => {
    const venue = (id: string, name: string) => ({ id, name, city: "nyc", public: true, hours: [], personaPriors: {} }) as never;
    const manager = new VenueManager({ seedVenues: [venue("v1", "First"), venue("v1", "Second"), venue("  ", "Blank"), venue("v2", "Other")] });
    expect(manager.getVenue("v1")?.name).toBe("First");
    expect(manager.getVenue("  ")).toBeUndefined();
    expect(manager.getVenue("v2")?.name).toBe("Other");
    const manager2 = new VenueManager({ seedVenues: [venue(" v3 ", "Padded"), venue("v1", "First"), venue(" v1 ", "Second")] }); expect(manager2.getVenue("v3")?.name).toBe("Padded"); expect(manager2.getVenue("v1")?.name).toBe("First");
  });
});
