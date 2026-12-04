import { expect, test } from "vitest";
import { VenueManager } from "../src/venue-manager.ts";

test("organic venues whose names slugify alike keep separate catalog records", () => {
  const venues = new VenueManager({ seedVenues: [] });
  const first = venues.recordOrganicMention("nyc", "Joe & Co", "Williamsburg");
  const second = venues.recordOrganicMention("nyc", "Joe Co", "Williamsburg");
  expect(second.id).not.toBe(first.id);
  expect(venues.count("nyc")).toBe(2);
  expect(venues.getVenue(first.id)?.name).toBe("Joe & Co");
  expect(venues.getVenue(second.id)?.name).toBe("Joe Co");
  expect(venues.recordOrganicMention("nyc", "Joe & Co", "Williamsburg").id).toBe(first.id);
  expect(venues.count("nyc")).toBe(2);
});
