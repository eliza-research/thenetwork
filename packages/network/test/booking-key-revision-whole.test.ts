import { describe, expect, it } from "vitest";
import { bookingNoticeKey, bookingNoticeRevision, venueBookingNoticeKey } from "../src/venue-booking-link.ts";

describe("booking notice key revision", () => {
  it("reads back the revision it wrote for a fractional revision", () => {
    expect(bookingNoticeRevision(venueBookingNoticeKey("opp1", "mem1", "venue1", 1.5))).toBe(1);
    expect(bookingNoticeRevision(bookingNoticeKey("opp1", "mem1", 2.9, 7))).toBe(2);
  });
  it("keeps whole revisions and the no-revision form unchanged", () => {
    expect(bookingNoticeRevision(venueBookingNoticeKey("opp1", "mem1", "venue1", 3))).toBe(3);
    expect(bookingNoticeRevision(venueBookingNoticeKey("opp1", "mem1", "venue1"))).toBe(0);
    expect(venueBookingNoticeKey("opp1", "mem1", "venue1", Number.NaN)).not.toContain(":r");
  });
});
