import { describe, expect, it } from "vitest";
import { yelpVenueQuery } from "../src/services/venue-search.ts";

describe("yelpVenueQuery city with a state suffix", () => {
  it("matches a venue in the named city", () => {
    const q = yelpVenueQuery({ natural_language_query: "Find a venue and whether Blue Bar in New York, NY is a bar or alcohol-centric." });
    expect(q.matches("Blue Bar", "New York")).toBe(true);
    expect(q.matches("Blue Bar", "NYC")).toBe(true);
  });
  it("matches other launch cities with a state suffix", () => {
    const sf = yelpVenueQuery({ natural_language_query: "Find a venue and whether Blue Bar in San Francisco, CA is a bar or alcohol-centric." });
    expect(sf.matches("Blue Bar", "San Francisco")).toBe(true);
    const mia = yelpVenueQuery({ natural_language_query: "Find a venue and whether Blue Bar in Miami, FL is a bar or alcohol-centric." });
    expect(mia.matches("Blue Bar", "Miami")).toBe(true);
  });
  it("still refuses the same name in another city", () => {
    const q = yelpVenueQuery({ natural_language_query: "Find a venue and whether Blue Bar in New York, NY is a bar or alcohol-centric." });
    expect(q.matches("Blue Bar", "Chicago")).toBe(false);
    expect(q.matches("Other Bar", "New York")).toBe(false);
  });
});
