import { expect, test } from "vitest";
import { parseLateArrivalReport } from "../src/group-late-arrival.ts";

// spec/groupLateArrival.md, "Tell the other booked participants I am running late":
// "just"/"only" only scales the stated amount — it does not hedge or negate it,
// unlike "maybe"/"probably" — so a minimizer report reads like the plain form.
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

test("an early, negated, or on-time minimizer text is not a late-arrival report", () => {
  expect(parseLateArrivalReport("running just 5 minutes early")).toEqual({ isLate: false });
  expect(parseLateArrivalReport("not just 5 minutes late")).toEqual({ isLate: false });
  expect(parseLateArrivalReport("just on time")).toEqual({ isLate: false });
});

test("a minimizer before a singular 'a minute' amount reads as one minute late", () => {
  expect(parseLateArrivalReport("just a minute late")).toEqual({ isLate: true, etaMinutes: 1 });
  expect(parseLateArrivalReport("only a minute late")).toEqual({ isLate: true, etaMinutes: 1 });
  expect(parseLateArrivalReport("running just a minute late")).toEqual({ isLate: true, etaMinutes: 1 });
  expect(parseLateArrivalReport("I'll be only a minute late")).toEqual({ isLate: true, etaMinutes: 1 });
  expect(parseLateArrivalReport("just a minute early")).toEqual({ isLate: false });
});

test("a minimizer before a singular 'a minute' amount in arrive/arriving and behind-by reports still reads", () => {
  expect(parseLateArrivalReport("I'll arrive just a minute late")).toEqual({ isLate: true, etaMinutes: 1 });
  expect(parseLateArrivalReport("arriving only a minute late")).toEqual({ isLate: true, etaMinutes: 1 });
  expect(parseLateArrivalReport("We're behind by just a minute")).toEqual({ isLate: true, etaMinutes: 1 });
  expect(parseLateArrivalReport("I'm behind by only a minute")).toEqual({ isLate: true, etaMinutes: 1 });
});

test("a minimizer before the amount in arrive/arriving and behind-by reports still reads", () => {
  expect(parseLateArrivalReport("I'll arrive only five minutes late")).toEqual({ isLate: true, etaMinutes: 5 });
  expect(parseLateArrivalReport("We're behind by just half an hour")).toEqual({ isLate: true, etaMinutes: 30 });
  expect(parseLateArrivalReport("I'll arrive just 5 minutes late")).toEqual({ isLate: true, etaMinutes: 5 });
  expect(parseLateArrivalReport("arriving only 10 minutes late")).toEqual({ isLate: true, etaMinutes: 10 });
  expect(parseLateArrivalReport("I'm behind by only 20 minutes")).toEqual({ isLate: true, etaMinutes: 20 });
  expect(parseLateArrivalReport("we're behind by just 5 minutes")).toEqual({ isLate: true, etaMinutes: 5 });
});
