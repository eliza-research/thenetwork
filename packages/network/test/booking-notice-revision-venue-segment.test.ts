import { describe, expect, it } from "vitest";
import { bookingNoticeKey, bookingNoticeRevision, venueBookingNoticeKey } from "../src/venue-booking-link.ts";

describe("bookingNoticeRevision venue segment", () => {
  it("does not read a venue segment like r2 as the revision", () => {
    expect(bookingNoticeRevision(venueBookingNoticeKey("opp1", "mem1", "r2"))).toBe(0);
    expect(bookingNoticeRevision(venueBookingNoticeKey("opp:1", "mem:1", "r2"))).toBe(0);
  });
  it("still reads a real revision after such a venue, and normal keys unchanged", () => {
    expect(bookingNoticeRevision(venueBookingNoticeKey("opp1", "mem1", "r2", 3))).toBe(3);
    expect(bookingNoticeRevision(venueBookingNoticeKey("opp1", "mem1", "venue1"))).toBe(0);
    expect(bookingNoticeRevision(venueBookingNoticeKey("opp1", "mem1", "venue1", 3))).toBe(3);
    expect(bookingNoticeRevision(bookingNoticeKey("opp1", "mem1", 2, 7))).toBe(2);
  });
});
