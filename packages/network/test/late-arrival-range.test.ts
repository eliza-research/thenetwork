import { expect, test } from "vitest";
import { parseLateArrivalReport } from "../src/group-late-arrival.ts";

// spec/groupLateArrival.md, "Tell the other booked participants I am running late":
// a direct late-arrival report reaches the other booked participants. A range
// amount states the same late arrival as its first amount, which is the amount
// the meetup arrival ETA already reads for "10-120 minutes late" (etaMinutes 10).
test("a range late-arrival report reads like its first amount", () => {
  expect(parseLateArrivalReport("running 5-10 minutes late")).toEqual({ isLate: true, etaMinutes: 5 });
  expect(parseLateArrivalReport("I'll be 10-15 minutes late")).toEqual({ isLate: true, etaMinutes: 10 });
  expect(parseLateArrivalReport("I'm running 10-120 minutes late")).toEqual({ isLate: true, etaMinutes: 10 });
  expect(parseLateArrivalReport("sorry, running 5–10 mins late")).toEqual({ isLate: true, etaMinutes: 5 });
  expect(parseLateArrivalReport("I'll be 1-2 hours late")).toEqual({ isLate: true, etaMinutes: 60 });
  expect(parseLateArrivalReport("arriving 5-10 minutes late")).toEqual({ isLate: true, etaMinutes: 5 });
});

test("a range in the past, a question, or a spelled compound is unchanged", () => {
  expect(parseLateArrivalReport("I was running 5-10 minutes late yesterday")).toEqual({ isLate: false });
  expect(parseLateArrivalReport("are you running 5-10 minutes late?")).toEqual({ isLate: false });
  expect(parseLateArrivalReport("running twenty-five minutes late")).toEqual({ isLate: true, etaMinutes: 25 });
  expect(parseLateArrivalReport("running 20 minutes late")).toEqual({ isLate: true, etaMinutes: 20 });
});
