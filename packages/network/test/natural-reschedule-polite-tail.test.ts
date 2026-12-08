import { describe, expect, test } from "vitest";
import { parseNamedRescheduleRequest, parseNaturalRescheduleRequest, parseRescheduleCommand } from "../src/rescheduling.ts";

// spec/meetingReschedule.md, "An explicit request names the existing and proposed start in the local time shown for the booking."
const NOW = Date.parse("2026-12-10T12:00:00Z");
const ORIGINAL_AT = Date.parse("2026-12-12T19:00:00Z");
const PROPOSED_AT = Date.parse("2026-12-13T19:00:00Z");
const TZ = "America/New_York";
const BOOKINGS = [{ meetingAt: ORIGINAL_AT }];
const EXPECTED = { kind: "request", originalAt: ORIGINAL_AT, proposedAt: PROPOSED_AT } as const;

describe("natural reschedule request with a polite tail", () => {
  test("a polite-tailed request names the same existing and proposed starts as the bare request", () => {
    for (const text of [
      "move my meeting from Saturday to Sunday thanks",
      "move my meeting from Saturday to Sunday, please",
      "can we move Saturday to Sunday please?",
      "push Saturday to Sunday, thank you",
      "reschedule my meeting from Saturday to Sunday thx",
      "move my meeting from Saturday to Sunday thanks so much",
      "move my meeting from Saturday to Sunday ty",
      "move my meeting from Saturday to Sunday, many thanks",
      "move my meeting from Saturday to Sunday many thank you!",
      "move my meeting from Saturday to Sunday thanks please",
      "move my meeting from Saturday to Sunday please thanks so much",
      "move it to Sunday, many thanks",
    ]) {
      expect(parseNaturalRescheduleRequest(text, { now: NOW, receivedAt: NOW, tz: TZ, bookings: BOOKINGS })).toEqual(EXPECTED);
      expect(parseRescheduleCommand(text, TZ, { now: NOW, bookings: BOOKINGS })).toEqual(EXPECTED);
      if (!text.startsWith("move it")) {
        expect(parseNamedRescheduleRequest(text, { now: NOW, receivedAt: NOW, tz: TZ, bookings: BOOKINGS })).toEqual(EXPECTED);
      }
    }
  });

  test("a quoted, conditional, or refused polite-tailed request stays unread", () => {
    for (const text of [
      "she said move my meeting from Saturday to Sunday thanks",
      "move my meeting from Saturday to Sunday if it rains, thanks",
      "don't move my meeting from Saturday to Sunday, thanks",
      "move my meeting from Saturday to Sunday thanks, she said",
    ]) {
      expect(parseNaturalRescheduleRequest(text, { now: NOW, receivedAt: NOW, tz: TZ, bookings: BOOKINGS })).toBeUndefined();
      expect(parseNamedRescheduleRequest(text, { now: NOW, receivedAt: NOW, tz: TZ, bookings: BOOKINGS })).toBeUndefined();
    }
  });
});
