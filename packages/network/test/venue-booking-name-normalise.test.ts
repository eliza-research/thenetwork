import { describe, expect, test } from "vitest";
import { venueBookingLink } from "../src/venue-booking-link.ts";

describe("venueBookingLink name normalisation", () => {
  test("extra spacing and a trailing full stop read like the canonical name in its city", () => {
    const link = "https://secure.brooklynmuseum.org/";
    expect(venueBookingLink("Brooklyn Museum", "nyc")).toBe(link);
    expect(venueBookingLink("Brooklyn  Museum", "nyc")).toBe(link);
    expect(venueBookingLink("Brooklyn Museum.", "nyc")).toBe(link);
    expect(venueBookingLink("  brooklyn museum!  ", "nyc")).toBe(link);
  });

  test("the city scope and unknown names are unchanged", () => {
    expect(venueBookingLink("Brooklyn Museum", "sf")).toBeUndefined();
    expect(venueBookingLink("Brooklyn Museum of Art", "nyc")).toBeUndefined();
    expect(venueBookingLink("   ", "nyc")).toBeUndefined();
  });
});
