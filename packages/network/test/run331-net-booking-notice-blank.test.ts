import { describe, expect, test } from "vitest";
import { bookingNoticeKey } from "../src/venue-booking-link.ts";

describe("net-booking-notice-blank", () => {
  test("net-booking-notice-blank", () => {
    expect(() => bookingNoticeKey("", " ", 1, 1)).toThrow(RangeError);
    expect(bookingNoticeKey("opp1", "mem1", 1, 2)).toBe("booking-notice:opp1:mem1:r1:2");
  });
});
