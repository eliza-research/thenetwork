import { describe, expect, test } from "vitest";
import { bookingNoticeRevision, venueBookingNoticeKey } from "../src/venue-booking-link.ts";

describe("net-venue-revision-huge", () => {
  test("net-venue-revision-huge", () => {
    expect(bookingNoticeRevision("venue-booking:opp:m:venue:r" + "9".repeat(400))).toBe(0);
    expect(bookingNoticeRevision(venueBookingNoticeKey("opp", "m", "venue", 3))).toBe(3);
  });
});
