import { describe, expect, test } from "vitest";
import { venueBookingLink } from "../src/venue-booking-link.ts";
describe("venueBookingLink name punctuation", () => {
  test("a trailing question mark or comma reads like the canonical name", () => {
    const link = "https://secure.brooklynmuseum.org/";
    expect(venueBookingLink("Brooklyn Museum?", "nyc")).toBe(link);
    expect(venueBookingLink("Brooklyn Museum,", "nyc")).toBe(link);
  });
});
