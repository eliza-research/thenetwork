import { expect, test } from "vitest";
import { parseLateArrivalReport } from "../src/group-late-arrival.ts";

// spec/groupLateArrival.md, "Tell the other booked participants I am running late":
// "I'm 10 minutes late" is the plainest spelling of the same report as
// "I'll be 10 minutes late" / "I'm running 10 minutes late", so it must
// reach the other booked participants with its ETA.
test("an I'm-<amount>-late report reads like the I'll-be form", () => {
  expect(parseLateArrivalReport("I'm 10 minutes late")).toEqual({ isLate: true, etaMinutes: 10 });
  expect(parseLateArrivalReport("I am 10 minutes late")).toEqual({ isLate: true, etaMinutes: 10 });
  expect(parseLateArrivalReport("im 10 minutes late")).toEqual({ isLate: true, etaMinutes: 10 });
  expect(parseLateArrivalReport("sorry, I'm 20 minutes late")).toEqual({ isLate: true, etaMinutes: 20 });
  expect(parseLateArrivalReport("I'm half an hour late")).toEqual({ isLate: true, etaMinutes: 30 });
  expect(parseLateArrivalReport("I'm an hour late")).toEqual({ isLate: true, etaMinutes: 60 });
  expect(parseLateArrivalReport("I'm twenty minutes late")).toEqual({ isLate: true, etaMinutes: 20 });
  expect(parseLateArrivalReport("I'm about 15 minutes behind")).toEqual({ isLate: true, etaMinutes: 15 });
  expect(parseLateArrivalReport("I'm a few minutes late")).toEqual({ isLate: true });
});

test("I'm-<amount> without late/behind, early, or in the past is not a report", () => {
  expect(parseLateArrivalReport("I'm 10 minutes away")).toEqual({ isLate: false });
  expect(parseLateArrivalReport("I'm 10 minutes early")).toEqual({ isLate: false });
  expect(parseLateArrivalReport("I'm 10 minutes late yesterday")).toEqual({ isLate: false });
  expect(parseLateArrivalReport("I was 10 minutes late")).toEqual({ isLate: false });
});
