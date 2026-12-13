import { describe, expect, it } from "vitest";
import { bookingNoticeKey, bookingNoticeRevision, venueBookingNoticeKey } from "../src/venue-booking-link.ts";
describe("booking notice revision keys", () => {
  it("fractional and non-finite revisions read back whole", () => {
    expect(bookingNoticeRevision(venueBookingNoticeKey("opp", "mem", "ven", 1.5))).toBe(1);
    expect(venueBookingNoticeKey("opp", "mem", "ven", Number.NaN)).toBe("venue-booking:opp:mem:ven");
    expect(bookingNoticeKey("opp", "mem", 2.9, 3.1)).toBe("booking-notice:opp:mem:r2:3");
    expect(bookingNoticeRevision(bookingNoticeKey("opp", "mem", 2.9, 3.1))).toBe(2);
  });
});
