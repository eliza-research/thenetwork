import { expect, test } from "vitest";
import { parseLateArrivalReport } from "../src/group-late-arrival.ts";

// spec/groupLateArrival.md, "Tell the other booked participants I am running late":
// a direct late-arrival report reaches the other booked participants. "A quarter
// hour late" states the same delay as "a quarter of an hour late".
test("a quarter-hour late-arrival report reads like the quarter-of-an-hour form", () => {
  expect(parseLateArrivalReport("I'll be a quarter hour late")).toEqual({ isLate: true, etaMinutes: 15 });
  expect(parseLateArrivalReport("I'll be a quarter-hour late")).toEqual({ isLate: true, etaMinutes: 15 });
  expect(parseLateArrivalReport("running a quarter hour late")).toEqual({ isLate: true, etaMinutes: 15 });
  expect(parseLateArrivalReport("I'll be a three-quarter hour late")).toEqual({ isLate: true, etaMinutes: 45 });
  expect(parseLateArrivalReport("I'll be a quarter of an hour late")).toEqual({ isLate: true, etaMinutes: 15 });
  expect(parseLateArrivalReport("I'll be half an hour late")).toEqual({ isLate: true, etaMinutes: 30 });
  expect(parseLateArrivalReport("I'll be a half hour late")).toEqual({ isLate: true, etaMinutes: 30 });
  expect(parseLateArrivalReport("I'll be a half-hour late")).toEqual({ isLate: true, etaMinutes: 30 });
});

test("en-dash and em-dash fraction forms read like the hyphen forms", () => {
  expect(parseLateArrivalReport("I'll be a quarter–hour late")).toEqual({ isLate: true, etaMinutes: 15 });
  expect(parseLateArrivalReport("I'll be a three–quarter hour late")).toEqual({ isLate: true, etaMinutes: 45 });
  expect(parseLateArrivalReport("I'll be a three-quarter–hour late")).toEqual({ isLate: true, etaMinutes: 45 });
  expect(parseLateArrivalReport("I'll be a half–hour late")).toEqual({ isLate: true, etaMinutes: 30 });
  expect(parseLateArrivalReport("I'll be a quarter—hour late")).toEqual({ isLate: true, etaMinutes: 15 });
  expect(parseLateArrivalReport("I'll be a three—quarter hour late")).toEqual({ isLate: true, etaMinutes: 45 });
  expect(parseLateArrivalReport("I'll be a half—hour late")).toEqual({ isLate: true, etaMinutes: 30 });
});

test("a quarter hour that is not a late arrival is not a report", () => {
  expect(parseLateArrivalReport("I'll be a quarter hour early")).toEqual({ isLate: false });
  expect(parseLateArrivalReport("the meeting lasts a quarter hour")).toEqual({ isLate: false });
});
