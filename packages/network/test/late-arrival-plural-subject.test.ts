import { expect, test } from "vitest";
import { parseLateArrivalReport } from "../src/group-late-arrival.ts";

// spec/groupLateArrival.md, "Tell the other booked participants I am running late":
// a booked participant travelling with someone reports for both, so the plural
// subject states the same late arrival as the singular form.
test("a plural-subject late-arrival report reads like the singular form", () => {
  expect(parseLateArrivalReport("We're running 20 minutes late")).toEqual({ isLate: true, etaMinutes: 20 });
  expect(parseLateArrivalReport("We are running 20 minutes late")).toEqual({ isLate: true, etaMinutes: 20 });
  expect(parseLateArrivalReport("sorry, we're running late")).toEqual({ isLate: true });
  expect(parseLateArrivalReport("We're 20 minutes late")).toEqual({ isLate: true, etaMinutes: 20 });
  expect(parseLateArrivalReport("We're an hour late")).toEqual({ isLate: true, etaMinutes: 60 });
  expect(parseLateArrivalReport("We're a bit late")).toEqual({ isLate: true });
  expect(parseLateArrivalReport("We'll be 20 minutes late")).toEqual({ isLate: true, etaMinutes: 20 });
  expect(parseLateArrivalReport("We will be a bit late")).toEqual({ isLate: true });
  expect(parseLateArrivalReport("We're going to be 20 minutes late")).toEqual({ isLate: true, etaMinutes: 20 });
  expect(parseLateArrivalReport("We're arriving 20 minutes late")).toEqual({ isLate: true, etaMinutes: 20 });
  expect(parseLateArrivalReport("We'll arrive 20 minutes late")).toEqual({ isLate: true, etaMinutes: 20 });
  expect(parseLateArrivalReport("We're delayed by 20 minutes")).toEqual({ isLate: true, etaMinutes: 20 });
});

test("a plural subject alone does not make a late-arrival report", () => {
  expect(parseLateArrivalReport("We're running late on rent")).toEqual({ isLate: false });
  expect(parseLateArrivalReport("We're 20 minutes late for rent")).toEqual({ isLate: false });
  expect(parseLateArrivalReport("We'll be there on time")).toEqual({ isLate: false });
  expect(parseLateArrivalReport("We're a group of four")).toEqual({ isLate: false });
  expect(parseLateArrivalReport("We were running 20 minutes late")).toEqual({ isLate: false });
});
