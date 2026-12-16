import { expect, test } from "vitest";
import { parseLateArrivalReport } from "../src/group-late-arrival.ts";

// spec/groupLateArrival.md, "Tell the other booked participants I am running late":
// a direct late-arrival report reaches the other booked participants. The arriving
// wording states the same future late arrival as "I'll be 20 minutes late".
test("an arriving late-arrival report reads like the I'll-be form", () => {
  expect(parseLateArrivalReport("I'll arrive 20 minutes late")).toEqual({ isLate: true, etaMinutes: 20 });
  expect(parseLateArrivalReport("I will arrive 20 minutes late")).toEqual({ isLate: true, etaMinutes: 20 });
  expect(parseLateArrivalReport("I'm arriving 20 minutes late")).toEqual({ isLate: true, etaMinutes: 20 });
  expect(parseLateArrivalReport("arriving 20 minutes late")).toEqual({ isLate: true, etaMinutes: 20 });
  expect(parseLateArrivalReport("I'll be arriving 20 minutes late")).toEqual({ isLate: true, etaMinutes: 20 });
  expect(parseLateArrivalReport("sorry, I'll arrive 20 minutes late")).toEqual({ isLate: true, etaMinutes: 20 });
  expect(parseLateArrivalReport("sorry, arriving half an hour late")).toEqual({ isLate: true, etaMinutes: 30 });
  expect(parseLateArrivalReport("arriving twenty minutes late")).toEqual({ isLate: true, etaMinutes: 20 });
  expect(parseLateArrivalReport("I'll arrive an hour late")).toEqual({ isLate: true, etaMinutes: 60 });
  expect(parseLateArrivalReport("I'll arrive late")).toEqual({ isLate: true });
  expect(parseLateArrivalReport("arriving a few minutes late")).toEqual({ isLate: true });
});

test("several minutes late reads like a few minutes late", () => {
  expect(parseLateArrivalReport("I'm several minutes late")).toEqual({ isLate: true });
  expect(parseLateArrivalReport("running several minutes late")).toEqual({ isLate: true });
  expect(parseLateArrivalReport("I'll be several minutes late")).toEqual({ isLate: true });
  expect(parseLateArrivalReport("several minutes behind schedule")).toEqual({ isLate: true });
  expect(parseLateArrivalReport("sorry, several minutes late")).toEqual({ isLate: true });
  expect(parseLateArrivalReport("several minutes early")).toEqual({ isLate: false });
});

test("arriving on time, early, soon, or in the past is not a late-arrival report", () => {
  expect(parseLateArrivalReport("I'll arrive on time")).toEqual({ isLate: false });
  expect(parseLateArrivalReport("I'll arrive 20 minutes early")).toEqual({ isLate: false });
  expect(parseLateArrivalReport("arriving soon")).toEqual({ isLate: false });
  expect(parseLateArrivalReport("I arrived 20 minutes late")).toEqual({ isLate: false });
  expect(parseLateArrivalReport("arriving 20 minutes late yesterday")).toEqual({ isLate: false });
});
