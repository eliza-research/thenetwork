import { expect, test } from "vitest";
import { isLateArrivalReport, parseLateArrivalReport } from "../src/group-late-arrival.ts";

test("zero minutes late states no lateness, like the spelled-out form", () => {
  expect(parseLateArrivalReport("I'm 0 minutes late")).toEqual({ isLate: false });
  expect(parseLateArrivalReport("I'll be 0 hours late")).toEqual({ isLate: false });
  expect(parseLateArrivalReport("sorry, delayed by 0 minutes")).toEqual({ isLate: false });
  expect(isLateArrivalReport("I'm 0 minutes late")).toBe(false);
});

test("a real lateness amount still reads as a report with its ETA", () => {
  expect(parseLateArrivalReport("I'm 1 minute late")).toEqual({ isLate: true, etaMinutes: 1 });
  expect(parseLateArrivalReport("I'll be 0 hours and 30 minutes late")).toEqual({ isLate: true, etaMinutes: 30 });
  expect(parseLateArrivalReport("I'm running late")).toEqual({ isLate: true });
});
