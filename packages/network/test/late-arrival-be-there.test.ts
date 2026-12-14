import { expect, test } from "vitest";
import { parseLateArrivalReport } from "../src/group-late-arrival.ts";

// spec/groupLateArrival.md, "Tell the other booked participants I am running late":
// a direct late-arrival report reaches the other booked participants. The be-there
// wording states the same future late arrival as "I'll be 10 minutes late".
test("a be-there late-arrival report reads like the I'll-be form", () => {
  expect(parseLateArrivalReport("I'll be there 10 minutes late")).toEqual({ isLate: true, etaMinutes: 10 });
  expect(parseLateArrivalReport("I will be there 10 minutes late")).toEqual({ isLate: true, etaMinutes: 10 });
  expect(parseLateArrivalReport("I'll be there about 10 minutes late")).toEqual({ isLate: true, etaMinutes: 10 });
  expect(parseLateArrivalReport("going to be there 20 minutes late")).toEqual({ isLate: true, etaMinutes: 20 });
  expect(parseLateArrivalReport("I'll be there half an hour late")).toEqual({ isLate: true, etaMinutes: 30 });
  expect(parseLateArrivalReport("I'll be there late")).toEqual({ isLate: true });
  expect(parseLateArrivalReport("I'll be 10 minutes late")).toEqual({ isLate: true, etaMinutes: 10 });
});

test("being there on time, early, soon, or in the past is not a late-arrival report", () => {
  expect(parseLateArrivalReport("I'll be there on time")).toEqual({ isLate: false });
  expect(parseLateArrivalReport("I'll be there 10 minutes early")).toEqual({ isLate: false });
  expect(parseLateArrivalReport("I'll be there soon")).toEqual({ isLate: false });
  expect(parseLateArrivalReport("I'll be there in 10 minutes")).toEqual({ isLate: false });
  expect(parseLateArrivalReport("I was there 10 minutes late")).toEqual({ isLate: false });
});
