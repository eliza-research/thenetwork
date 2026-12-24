import { expect, test } from "vitest";
import { parseLateArrivalReport } from "../src/group-late-arrival.ts";

// spec/groupLateArrival.md, "Tell the other booked participants I am running late":
// "sorry, stuck in traffic, running late" already reads as a direct report, so
// stating how late in the same two clauses must not drop it.
test("a stuck-in-traffic report keeps its stated amount", () => {
  expect(parseLateArrivalReport("stuck in traffic, running 20 minutes late")).toEqual({ isLate: true, etaMinutes: 20 });
  expect(parseLateArrivalReport("sorry, stuck in traffic, running twenty minutes late")).toEqual({ isLate: true, etaMinutes: 20 });
  expect(parseLateArrivalReport("stuck in traffic and running half an hour late")).toEqual({ isLate: true, etaMinutes: 30 });
  expect(parseLateArrivalReport("I'm stuck in traffic, running 10 minutes late")).toEqual({ isLate: true, etaMinutes: 10 });
  expect(parseLateArrivalReport("sorry, stuck in traffic and running late")).toEqual({ isLate: true });
  expect(parseLateArrivalReport("running 20 minutes late, stuck in traffic")).toEqual({ isLate: true, etaMinutes: 20 });
  expect(parseLateArrivalReport("I'm stuck in traffic, I'll be 20 minutes late")).toEqual({ isLate: true, etaMinutes: 20 });
});

test("past, third-person, and questioned traffic stays out", () => {
  expect(parseLateArrivalReport("stuck in traffic, running 20 minutes late yesterday")).toEqual({ isLate: false });
  expect(parseLateArrivalReport("she's stuck in traffic, running 20 minutes late")).toEqual({ isLate: false });
  expect(parseLateArrivalReport("stuck in traffic yesterday was awful")).toEqual({ isLate: false });
  expect(parseLateArrivalReport("are you stuck in traffic, running late?")).toEqual({ isLate: false });
});

test("compound amounts after the traffic lead keep the full ETA", () => {
  expect(parseLateArrivalReport("stuck in traffic, running one hour and ten minutes late")).toEqual({ isLate: true, etaMinutes: 70 });
  expect(parseLateArrivalReport("I'm stuck in traffic, running 1 hour and 10 minutes late")).toEqual({ isLate: true, etaMinutes: 70 });
  expect(parseLateArrivalReport("sorry, stuck in traffic and running an hour and a half late")).toEqual({ isLate: true, etaMinutes: 90 });
});

test("an apology plus stuck traffic alone still reads late", () => {
  expect(parseLateArrivalReport("sorry, stuck in traffic")).toEqual({ isLate: true });
  expect(parseLateArrivalReport("sorry! stuck in traffic")).toEqual({ isLate: true });
  expect(parseLateArrivalReport("sorry, I'm stuck in traffic")).toEqual({ isLate: true });
});
