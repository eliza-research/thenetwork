import { expect, test } from "vitest";
import { parseNaturalReschedule } from "../src/rescheduling.ts";

// Monday Dec 14 2026, 12:00 EST; original meeting Thursday Dec 17, 19:00 EST.
const NOW_MS = Date.UTC(2026, 11, 14, 17, 0);
const ORIGINAL_AT = Date.UTC(2026, 11, 18, 0, 0);
const TZ = "America/New_York";
const parse = (body: string) => parseNaturalReschedule(body, { nowMs: NOW_MS, tz: TZ, originalAt: ORIGINAL_AT });

test("two offered days do not compose the first day with the second slot's time", () => {
  // Was Friday 10:00 (Saturday's morning), Friday 20:00 (Saturday's 8), and
  // Saturday 19:00 (Friday's 7) respectively: slots nobody offered.
  expect(parse("move it to Friday evening or Saturday morning")).toBeUndefined();
  expect(parse("move it to Friday at 7 or Saturday at 8")).toBeUndefined();
  expect(parse("move it to Saturday at 8 or Friday at 7")).toBeUndefined();
  expect(parse("move it to Friday or Saturday")).toBeUndefined();
});

test("a single offered day still reads, including a refused second day", () => {
  expect(parse("move it to Friday evening"))
    .toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: Date.UTC(2026, 11, 19, 0, 0) });
  expect(parse("move it to Friday, not Saturday or Sunday"))
    .toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: Date.UTC(2026, 11, 19, 0, 0) });
  expect(parse("move it to Friday or Friday evening"))
    .toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: Date.UTC(2026, 11, 19, 0, 0) });
});
