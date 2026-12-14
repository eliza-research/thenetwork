import { describe, expect, test } from "vitest";
import { bookingNoticeRevision } from "../src/venue-booking-link.ts";

describe("net-venue-revision-unsafe", () => {
  test("net-venue-revision-unsafe", () => {
    expect(bookingNoticeRevision("venue_booking_notice:o1:r99999999999999999999999")).toBe(0);
    expect(bookingNoticeRevision("venue_booking_notice:o1:r3")).toBe(3);
  });
});
