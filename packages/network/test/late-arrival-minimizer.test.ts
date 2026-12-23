import { expect, test } from "vitest";
import { parseLateArrivalReport } from "../src/group-late-arrival.ts";

// spec/groupLateArrival.md, "Tell the other booked participants I am running late":
// a direct late-arrival report reaches the other booked participants. A minimizer
// ("just"/"only") before the amount states the same certain late arrival as the
// about/like/a-little forms, so it reads with the same ETA.
test("a just/only minimizer late-arrival report reads like the plain form", () => {
  expect(parseLateArrivalReport("running just 5 minutes late")).toEqual({ isLate: true, etaMinutes: 5 });
  expect(parseLateArrivalReport("running only 5 minutes late")).toEqual({ isLate: true, etaMinutes: 5 });
  expect(parseLateArrivalReport("I'll be just 5 minutes late")).toEqual({ isLate: true, etaMinutes: 5 });
  expect(parseLateArrivalReport("just 5 minutes late")).toEqual({ isLate: true, etaMinutes: 5 });
  expect(parseLateArrivalReport("only 5 minutes late, sorry")).toEqual({ isLate: true, etaMinutes: 5 });
  expect(parseLateArrivalReport("running just a few minutes late")).toEqual({ isLate: true });
  expect(parseLateArrivalReport("running just half an hour late")).toEqual({ isLate: true, etaMinutes: 30 });
  expect(parseLateArrivalReport("running only an hour late")).toEqual({ isLate: true, etaMinutes: 60 });
  expect(parseLateArrivalReport("delayed just 5 minutes")).toEqual({ isLate: true, etaMinutes: 5 });
  expect(parseLateArrivalReport("late by just 5 minutes")).toEqual({ isLate: true, etaMinutes: 5 });
  expect(parseLateArrivalReport("I'm just running late")).toEqual({ isLate: true });
  expect(parseLateArrivalReport("sorry, just running 5 minutes late")).toEqual({ isLate: true, etaMinutes: 5 });
});

test("a minimizer does not turn a non-report into a late-arrival report", () => {
  expect(parseLateArrivalReport("running just 5 minutes early")).toEqual({ isLate: false });
  expect(parseLateArrivalReport("not just 5 minutes late")).toEqual({ isLate: false });
  expect(parseLateArrivalReport("just on time")).toEqual({ isLate: false });
});
