import { expect, test } from "vitest";
import { bookingNoticeKey, bookingNoticeRevision, venueBookingNoticeKey } from "../src/venue-booking-link.ts";

test("a revision past the safe-integer range still round-trips through its key", () => {
  const key = venueBookingNoticeKey("opp1", "d", "brooklyn-museum", 1e21);
  expect(key).not.toContain("e+");
  expect(bookingNoticeRevision(key)).toBe(Number.MAX_SAFE_INTEGER);
  expect(bookingNoticeRevision(bookingNoticeKey("opp1", "d", 1e21, 7))).toBe(Number.MAX_SAFE_INTEGER);
  expect(bookingNoticeRevision(venueBookingNoticeKey("opp1", "d", "brooklyn-museum", 2))).toBe(2);
});
