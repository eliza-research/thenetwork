import { describe, expect, test } from "vitest";
import { venueBookingLink } from "../src/venue-booking-link.ts";

describe("network-venue-booking-link-comma", () => {
  test("network-venue-booking-link-comma", () => {
    expect(venueBookingLink("Brooklyn Museum,")).toBe("https://secure.brooklynmuseum.org/");
    expect(venueBookingLink("Brooklyn Museum")).toBe("https://secure.brooklynmuseum.org/");
  });
});
