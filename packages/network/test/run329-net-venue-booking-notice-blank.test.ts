import { describe, expect, test } from "vitest";
import { bookingNoticeKey, venueBookingNoticeKey } from "../src/venue-booking-link.ts";

describe("net-venue-booking-notice-blank", () => {
  test("net-venue-booking-notice-blank", () => {
    expect(() => venueBookingNoticeKey("", "", "")).toThrow(); expect(() => venueBookingNoticeKey("opp1", "  ", "venue1")).toThrow();
    expect(venueBookingNoticeKey("opp1", "m1", "venue1")).toContain("opp1"); expect(() => bookingNoticeKey("opp1", "  ", 1, 1)).toThrow(); expect(bookingNoticeKey("opp1", "m1", 1, 1)).toContain("opp1");
  });
});
