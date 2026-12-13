import { expect, test } from "vitest";
import { parseLateArrivalReport } from "../src/group-late-arrival.ts";

// spec/groupLateArrival.md, "Tell the other booked participants I am running late":
// the apology-headed forms state the same late arrival as the bare forms, which
// already read ("I'll be 20 minutes late", "I'm late", "Sorry, I'm running late").
test("a sorry-headed I'll-be / I'm-late report reads like the bare form", () => {
  expect(parseLateArrivalReport("Sorry, I'll be 20 minutes late")).toEqual({ isLate: true, etaMinutes: 20 });
  expect(parseLateArrivalReport("sorry I'll be late")).toEqual({ isLate: true });
  expect(parseLateArrivalReport("Sorry, I will be half an hour late")).toEqual({ isLate: true, etaMinutes: 30 });
  expect(parseLateArrivalReport("Sorry, I'm late")).toEqual({ isLate: true });
  expect(parseLateArrivalReport("sorry, im late, 10 minutes")).toEqual({ isLate: true, etaMinutes: 10 });
});

test("a sorry head does not turn other messages into late reports", () => {
  expect(parseLateArrivalReport("Sorry, I'll be on time")).toEqual({ isLate: false });
  expect(parseLateArrivalReport("Sorry, I was 20 minutes late")).toEqual({ isLate: false });
  expect(parseLateArrivalReport("Sorry, are you late?")).toEqual({ isLate: false });
});
