import { expect, test } from "vitest";
import { parseLateArrivalReport } from "../src/group-late-arrival.ts";

// spec/groupLateArrival.md, "Tell the other booked participants I am running late":
// an apology opener ("apologies", "my apologies") states the same direct report as
// "sorry", and a trailing "eta <amount>" states the same ETA as "by <amount>".
test("an apologies opener and an eta tail read as a late-arrival report", () => {
  expect(parseLateArrivalReport("apologies, I'm running late")).toEqual({ isLate: true });
  expect(parseLateArrivalReport("my apologies, I'll be 20 minutes late")).toEqual({ isLate: true, etaMinutes: 20 });
  expect(parseLateArrivalReport("running late, eta 20 min")).toEqual({ isLate: true, etaMinutes: 20 });
  expect(parseLateArrivalReport("running late, eta: twenty minutes")).toEqual({ isLate: true, etaMinutes: 20 });
  expect(parseLateArrivalReport("sorry, running late (eta 15 min)")).toEqual({ isLate: true, etaMinutes: 15 });
});

test("an eta or apology without a late report is not one", () => {
  expect(parseLateArrivalReport("eta 20 min")).toEqual({ isLate: false });
  expect(parseLateArrivalReport("apologies, I'll arrive on time")).toEqual({ isLate: false });
  expect(parseLateArrivalReport("apologies for the delay")).toEqual({ isLate: false });
  expect(parseLateArrivalReport("running late, eta soon")).toEqual({ isLate: false });
});
