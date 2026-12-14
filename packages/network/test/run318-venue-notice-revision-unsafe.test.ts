import { describe, expect, test } from "vitest";
import { bookingNoticeKey, bookingNoticeRevision, venueBookingNoticeKey } from "../src/venue-booking-link.ts";

describe("venue-notice-revision-unsafe", () => {
  test("venue-notice-revision-unsafe", () => {
    expect(venueBookingNoticeKey("opp", "m1", "v1", 1e20)).toContain(`:r${Number.MAX_SAFE_INTEGER}`);
    expect(bookingNoticeRevision(bookingNoticeKey("opp", "m1", 1e20, 1))).toBe(Number.MAX_SAFE_INTEGER);
    expect(venueBookingNoticeKey("opp", "m1", "v1", 3)).toContain(":r3");
  });
});
