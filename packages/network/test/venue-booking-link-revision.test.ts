import { expect, test } from "vitest";
import {
  approvedVenueBookingLink,
  bookingNoticeKey,
  bookingNoticeRevision,
  venueBookingNoticeKey,
} from "../src/venue-booking-link.ts";

// spec/venueBookingLink.md, "Recheck the original confirmation before delivery"
// spec/meetingReschedule.md, "The original booking notice belongs to the original confirmed seat"
test("a confirmation created at the current revision keeps its venue booking link", () => {
  const link = "https://secure.brooklynmuseum.org/";
  const booking = {
    stage: "scheduled",
    review: { decision: "approve" },
    participants: ["a", "b", "d"],
    meetingAt: 2_000,
    scheduleRevision: 1,
    venueId: "brooklyn-museum",
    venue: "Brooklyn Museum",
    venueArea: "Prospect Heights",
  };
  expect(approvedVenueBookingLink(booking, "d", true, 1_000, `You're in.\n${link}`, true, "nyc", 1)).toBe(link);
  const key = venueBookingNoticeKey("opp1", "d", "brooklyn-museum", 1);
  expect(bookingNoticeRevision(key)).toBe(1);
  expect(bookingNoticeRevision(bookingNoticeKey("opp1", "d", 1, 7))).toBe(1);
  expect(bookingNoticeRevision(venueBookingNoticeKey("opp1", "d", "brooklyn-museum"))).toBe(0);
  expect(approvedVenueBookingLink(booking, "d", true, 1_000, `You're in.\n${link}`, true, "nyc", 0)).toBeUndefined();
});

test("bookingNoticeRevision requires the exact revision segment position and venueBookingLink rejects non-finite timestamps", () => {
  expect(bookingNoticeRevision(venueBookingNoticeKey("opp1", "d", "r5", 0))).toBe(0);
  expect(bookingNoticeRevision(venueBookingNoticeKey("opp1", "d", "r5", 2))).toBe(2);
  expect(bookingNoticeRevision("cofounder-intro:reveal:venue-booking:opp1:d:r5")).toBe(0);
  expect(bookingNoticeRevision("cofounder-intro:reveal:venue-booking:opp1:d:r5:r2")).toBe(2);
  expect(bookingNoticeRevision("venue-booking:r9")).toBe(0);
  expect(bookingNoticeRevision("booking-notice:opp1:r4:1")).toBe(0);
  expect(bookingNoticeRevision("booking-notice:opp1:d:extra:r4:1")).toBe(0);

  const link = "https://secure.brooklynmuseum.org/";
  const booking = {
    stage: "scheduled",
    review: { decision: "approve" },
    participants: ["a", "b", "d"],
    meetingAt: Number.POSITIVE_INFINITY,
    scheduleRevision: 1,
    venueId: "brooklyn-museum",
    venue: "Brooklyn Museum",
    venueArea: "Prospect Heights",
  };
  expect(approvedVenueBookingLink(booking, "d", true, 1_000, `You're in.\n${link}`, true, "nyc", 1)).toBeUndefined();
  expect(approvedVenueBookingLink({ ...booking, meetingAt: 2_000 }, "d", true, Number.NEGATIVE_INFINITY, `You're in.\n${link}`, true, "nyc", 1)).toBeUndefined();
});
