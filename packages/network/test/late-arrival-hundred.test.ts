import { expect, test } from "vitest";
import { parseLateArrivalReport } from "../src/group-late-arrival.ts";

// spec/groupLateArrival.md, "Tell the other booked participants I am running late":
// a spelled-out amount reads as its digits, so a hundred minutes reads like 100
// minutes (the ETA stays capped at 90 either way).
test("a spelled-out hundred minutes reads like the digit amount", () => {
  expect(parseLateArrivalReport("running 100 minutes late")).toEqual({ isLate: true, etaMinutes: 90 });
  expect(parseLateArrivalReport("running one hundred minutes late")).toEqual({ isLate: true, etaMinutes: 90 });
  expect(parseLateArrivalReport("running a hundred minutes late")).toEqual({ isLate: true, etaMinutes: 90 });
  expect(parseLateArrivalReport("I'll be one hundred and twenty minutes late")).toEqual({ isLate: true, etaMinutes: 90 });
  expect(parseLateArrivalReport("running late by one hundred and five minutes")).toEqual({ isLate: true, etaMinutes: 90 });
  expect(parseLateArrivalReport("sorry, running two hundred minutes late")).toEqual({ isLate: true, etaMinutes: 90 });
  expect(parseLateArrivalReport("arriving one hundred minutes late")).toEqual({ isLate: true, etaMinutes: 90 });
});

test("amounts under a hundred and non-late hundreds are unchanged", () => {
  expect(parseLateArrivalReport("running ninety-five minutes late")).toEqual({ isLate: true, etaMinutes: 90 });
  expect(parseLateArrivalReport("running sixty-five minutes late")).toEqual({ isLate: true, etaMinutes: 65 });
  expect(parseLateArrivalReport("running twenty minutes late")).toEqual({ isLate: true, etaMinutes: 20 });
  expect(parseLateArrivalReport("I'll be there in one hundred minutes")).toEqual({ isLate: false });
  expect(parseLateArrivalReport("one hundred people are running late")).toEqual({ isLate: false });
  expect(parseLateArrivalReport("running one hundred minutes early")).toEqual({ isLate: false });
});
