import { describe, expect, test } from "vitest";
import { VenueManager } from "../src/venue-manager.ts";

describe("recordOrganicMention accented names", () => {
  test("the accented and unaccented spellings are one venue", () => {
    const venues = new VenueManager({ seedVenues: [] });
    const accented = venues.recordOrganicMention("nyc", "Café Lumière", "Williamsburg");
    const plain = venues.recordOrganicMention("nyc", "Cafe Lumiere", "Williamsburg");
    expect(accented.id).toBe("org-nyc-cafe-lumiere");
    expect(plain.id).toBe(accented.id);
    expect(venues.count("nyc")).toBe(1);
  });

  test("a different name, or the same name in another city, stays separate", () => {
    const venues = new VenueManager({ seedVenues: [] });
    venues.recordOrganicMention("nyc", "Café Lumière", "Williamsburg");
    venues.recordOrganicMention("nyc", "Blue Bottle Coffee", "Williamsburg");
    venues.recordOrganicMention("sf", "Cafe Lumiere", "Mission");
    expect(venues.count("nyc")).toBe(2);
    expect(venues.count("sf")).toBe(1);
  });
});
