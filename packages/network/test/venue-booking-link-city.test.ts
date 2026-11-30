import { describe, expect, test } from "vitest";
import { VENUES } from "../src/geo.ts";
import { venueBookingLink } from "../src/venue-booking-link.ts";

describe("venueBookingLink city scoping", () => {
  test("does not return an NYC venue booking URL when a non-NYC city is requested by name", () => {
    const nycBooked = VENUES.find(v => v.bookingUrl);
    expect(nycBooked).toBeDefined();

    expect(venueBookingLink(nycBooked!.name, "nyc")).toBe(nycBooked!.bookingUrl);
    expect(venueBookingLink(nycBooked!.name, "sf")).toBeUndefined();
    expect(venueBookingLink(nycBooked!.id, "chicago")).toBeUndefined();
  });

  test("does not resolve an NYC curated booking URL for a booking scoped to another city", () => {
    const nycBooked = VENUES.find(v => v.bookingUrl)!;
    const now = Date.UTC(2026, 10, 30, 12, 0, 0);
    const booking = {
      stage: "scheduled",
      review: { decision: "approve" },
      participants: ["m1", "m2"],
      meetingAt: now + 3600_000,
      venueId: nycBooked.id,
      venue: nycBooked.name,
      venueArea: nycBooked.neighborhood,
      city: "sf" as const,
    };

    expect(venueBookingLink(booking, "m1", true, now)).toBeUndefined();
    expect(venueBookingLink({ ...booking, city: "nyc" }, "m1", true, now)).toBe(nycBooked.bookingUrl);
  });
});
