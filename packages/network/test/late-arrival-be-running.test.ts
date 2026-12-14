import { expect, test } from "vitest";
import { parseLateArrivalReport } from "../src/group-late-arrival.ts";

test("a future running late report reads like the I'll-be form", () => {
  expect(parseLateArrivalReport("I'll be 10 minutes late")).toEqual({ isLate: true, etaMinutes: 10 });
  expect(parseLateArrivalReport("I'll be running 10 minutes late")).toEqual({ isLate: true, etaMinutes: 10 });
  expect(parseLateArrivalReport("I will be running late")).toEqual({ isLate: true });
  expect(parseLateArrivalReport("I'm going to be running 20 minutes late")).toEqual({ isLate: true, etaMinutes: 20 });
  expect(parseLateArrivalReport("sorry, I'll be running a bit late")).toEqual({ isLate: true });
  expect(parseLateArrivalReport("I'll be running half an hour late")).toEqual({ isLate: true, etaMinutes: 30 });
});

test("running on time, early, or in the past is not a late report", () => {
  expect(parseLateArrivalReport("I'll be running on time")).toEqual({ isLate: false });
  expect(parseLateArrivalReport("I'll be running 10 minutes early")).toEqual({ isLate: false });
  expect(parseLateArrivalReport("I was running 10 minutes late")).toEqual({ isLate: false });
  expect(parseLateArrivalReport("I'll be running a marathon")).toEqual({ isLate: false });
});
