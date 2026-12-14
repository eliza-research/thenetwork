import { describe, expect, test } from "vitest";
import { bookingNoticeRevision, venueBookingNoticeKey } from "../src/venue-booking-link.ts";

describe("net-venue-notice-huge-revision", () => {
  test("net-venue-notice-huge-revision", () => {
    const key = venueBookingNoticeKey("o1", "m1", "v1", 1e21);
    expect(key.endsWith(":r9007199254740991")).toBe(true); expect(bookingNoticeRevision(key)).toBe(9007199254740991);
    expect(venueBookingNoticeKey("o1", "m1", "v1", 2).endsWith(":r2")).toBe(true); expect(venueBookingNoticeKey("o1", "m1", "v1", 2e21)).toBe(key); expect(venueBookingNoticeKey("o1", "m1", "v1", Number.MAX_SAFE_INTEGER).endsWith(":r9007199254740991")).toBe(true);
  });
});
