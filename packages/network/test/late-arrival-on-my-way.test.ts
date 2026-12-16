import { expect, test } from "vitest";
import { parseLateArrivalReport } from "../src/group-late-arrival.ts";

// spec/groupLateArrival.md, "Tell the other booked participants I am running late":
// a direct late-arrival report reaches the other booked participants. A travel
// lead-in states the same report as the bare form that follows it.
test("a late-arrival report behind a travel lead-in reads like the bare form", () => {
  expect(parseLateArrivalReport("on my way, running 10 minutes late")).toEqual({ isLate: true, etaMinutes: 10 });
  expect(parseLateArrivalReport("omw, running 10 minutes late")).toEqual({ isLate: true, etaMinutes: 10 });
  expect(parseLateArrivalReport("heading there now, I'll be 10 minutes late")).toEqual({ isLate: true, etaMinutes: 10 });
  expect(parseLateArrivalReport("leaving now, sorry, running late")).toEqual({ isLate: true });
  expect(parseLateArrivalReport("on my way, running twenty minutes late")).toEqual({ isLate: true, etaMinutes: 20 });
  expect(parseLateArrivalReport("on my way, half an hour late")).toEqual({ isLate: true, etaMinutes: 30 });
});

test("a travel lead-in without a late report is not a late-arrival report", () => {
  expect(parseLateArrivalReport("on my way, see you in 10 minutes")).toEqual({ isLate: false });
  expect(parseLateArrivalReport("on my way, running errands")).toEqual({ isLate: false });
  expect(parseLateArrivalReport("heading there now, on time")).toEqual({ isLate: false });
  expect(parseLateArrivalReport("on my way")).toEqual({ isLate: false });
});
