import { describe, expect, test } from "vitest";
import { venueBookingLink } from "../src/venue-booking-link.ts";

describe("net-venue-booking-city-case", () => {
  test("net-venue-booking-city-case", () => {
    expect(venueBookingLink("Brooklyn Museum", "NYC" as never)).toBe(venueBookingLink("Brooklyn Museum", "nyc" as never));
    expect(venueBookingLink("Brooklyn Museum", "nyc" as never)).toBeDefined();
  });
});
