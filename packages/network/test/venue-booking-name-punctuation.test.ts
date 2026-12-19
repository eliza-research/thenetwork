import { describe, expect, test } from "vitest";
import { venueBookingLink } from "../src/venue-booking-link.ts";

describe("venueBookingLink trailing sentence punctuation", () => {
  test("a name copied with trailing comma, semicolon or colon reads like the canonical name", () => {
    const link = "https://secure.brooklynmuseum.org/";
    expect(venueBookingLink("Brooklyn Museum,", "nyc")).toBe(link);
    expect(venueBookingLink("Brooklyn Museum;", "nyc")).toBe(link);
    expect(venueBookingLink("  brooklyn museum:  ", "nyc")).toBe(link);
  });

  test("unknown names and the city scope are unchanged", () => {
    expect(venueBookingLink("Brooklyn Museum of Art,", "nyc")).toBeUndefined();
    expect(venueBookingLink("Brooklyn Museum,", "sf")).toBeUndefined();
  });
});
