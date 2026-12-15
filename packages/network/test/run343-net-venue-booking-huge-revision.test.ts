import { describe, expect, test } from "vitest";
import { bookingNoticeKey, bookingNoticeRevision, venueBookingNoticeKey } from "../src/venue-booking-link.ts";

describe("net-venue-booking-huge-revision", () => {
  test("net-venue-booking-huge-revision", () => {
    expect(venueBookingNoticeKey("opp", "a", "venue", 1e21)).toBe(venueBookingNoticeKey("opp", "a", "venue", 0));
    expect(bookingNoticeRevision(bookingNoticeKey("opp", "a", 3, 1))).toBe(3);
    expect(venueBookingNoticeKey("opp", "a", "venue", 2)).toContain(":r2");
  });
});
