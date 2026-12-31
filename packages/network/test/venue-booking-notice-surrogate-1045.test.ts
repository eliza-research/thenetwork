import { describe, expect, test } from "vitest";
import { bookingNoticeKey, venueBookingNoticeKey } from "../src/venue-booking-link.ts";

describe("booking notice keys with lone surrogates", () => {
  test("an unpaired surrogate in an id is replaced, not thrown on", () => {
    expect(venueBookingNoticeKey("opp\ud800", "mem\udc00", "ven\ud800x", 2))
      .toBe("venue-booking:opp%EF%BF%BD:mem%EF%BF%BD:ven%EF%BF%BDx:r2");
    expect(bookingNoticeKey("opp\ud800", "mem", 1, 3)).toBe("booking-notice:opp%EF%BF%BD:mem:r1:3");
  });

  test("ordinary and paired-surrogate ids encode as before", () => {
    expect(venueBookingNoticeKey("opp:1", "mem 2", "venue", 0)).toBe("venue-booking:opp%3A1:mem%202:venue");
    expect(bookingNoticeKey("opp\u{1F600}", "mem", 0, 0)).toBe("booking-notice:opp%F0%9F%98%80:mem:r0:0");
  });
});
