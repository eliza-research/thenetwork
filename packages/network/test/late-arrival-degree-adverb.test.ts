import { expect, test } from "vitest";
import { parseLateArrivalReport } from "../src/group-late-arrival.ts";

// A degree adverb states the same direct late arrival as the "a little"
// form: "I'm very late" already read as a report, but the running and
// I'll-be forms ("running very late", "I'll be slightly late") and the
// "slightly" spelling of the I'm form read as no report at all.
test("a degree-adverb late-arrival report reads like the a-little form", () => {
  expect(parseLateArrivalReport("running very late")).toEqual({ isLate: true });
  expect(parseLateArrivalReport("running so late")).toEqual({ isLate: true });
  expect(parseLateArrivalReport("running really late")).toEqual({ isLate: true });
  expect(parseLateArrivalReport("running slightly late")).toEqual({ isLate: true });
  expect(parseLateArrivalReport("I'm running very late")).toEqual({ isLate: true });
  expect(parseLateArrivalReport("sorry, running very late")).toEqual({ isLate: true });
  expect(parseLateArrivalReport("running very behind schedule")).toEqual({ isLate: true });
  expect(parseLateArrivalReport("I'll be very late")).toEqual({ isLate: true });
  expect(parseLateArrivalReport("I'll be slightly late")).toEqual({ isLate: true });
  expect(parseLateArrivalReport("I'm slightly late")).toEqual({ isLate: true });
  expect(parseLateArrivalReport("I'm slightly behind schedule")).toEqual({ isLate: true });
  expect(parseLateArrivalReport("running very late, about 20 minutes")).toEqual({ isLate: true, etaMinutes: 20 });
  expect(parseLateArrivalReport("I'm a little late")).toEqual({ isLate: true });
});

test("a degree adverb with early, on time, or a past day is not a late-arrival report", () => {
  expect(parseLateArrivalReport("running very early")).toEqual({ isLate: false });
  expect(parseLateArrivalReport("I'll be very early")).toEqual({ isLate: false });
  expect(parseLateArrivalReport("I'm slightly early")).toEqual({ isLate: false });
  expect(parseLateArrivalReport("I'm very late yesterday")).toEqual({ isLate: false });
});
