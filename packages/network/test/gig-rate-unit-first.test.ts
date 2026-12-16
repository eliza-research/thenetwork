import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a gig rate unit stated before the amount is read", () => {
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, hourly rate $50")).toMatchObject({ rateUnit: "hourly", rateMinCents: 5000 });
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, daily rate $300")).toMatchObject({ rateUnit: "daily", rateMinCents: 30000 });
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, hourly rate $50-$60")).toMatchObject({ rateUnit: "hourly", rateMinCents: 5000, rateMaxCents: 6000 });
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, hourly rate is $50")).toMatchObject({ rateUnit: "hourly", rateMinCents: 5000 });
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, flat rate $500")).toMatchObject({ rateUnit: "fixed", rateMinCents: 50000 });
  expect(parseGigPosting("hourly rate starts at $50")).toMatchObject({ rateUnit: "hourly", rateMinCents: 5000 });
  expect(parseGigPosting("hourly rate from $50")).toMatchObject({ rateUnit: "hourly", rateMinCents: 5000 });
  expect(parseGigPosting("hourly rate is around $50")).toMatchObject({ rateUnit: "hourly", rateMinCents: 5000 });
  expect(parseGigPosting("daily rate starting at $300")).toMatchObject({ rateUnit: "daily", rateMinCents: 30000 });
});

test("a conflicting unit is a conflict, and suffix controls are unchanged", () => {
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, hourly rate $50/day").rateConflict).toBe(true);
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr")).toMatchObject({ rateUnit: "hourly", rateMinCents: 5000 });
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $500 fixed")).toMatchObject({ rateUnit: "fixed", rateMinCents: 50000 });
});

test("explicit rate units survive spelled dollar amounts and nearby shift durations", () => {
  expect(parseGigPosting("hourly rate 50-60 dollars")).toMatchObject({ rateUnit: "hourly", rateMinCents: 5000, rateMaxCents: 6000 });
  expect(parseGigPosting("hourly rate 50 dollars per hour")).toMatchObject({ rateUnit: "hourly", rateMinCents: 5000 });
  expect(parseGigPosting("hourly rate $20 - 40 hours a week")).toMatchObject({ rateUnit: "hourly", rateMinCents: 2000, rateMaxCents: 2000 });
  expect(parseGigPosting("daily rate $300 - 4 days")).toMatchObject({ rateUnit: "daily", rateMinCents: 30000, rateMaxCents: 30000 });
  expect(parseGigPosting("50 dollars").rateMinCents).toBeUndefined();
});

test.each([
  "daily rate 200 dollars per hour", "hourly rate 250 dollars a day", "hourly rate $250 dollars a day",
  "daily rate 200-300 dollars an hour", "hourly rate 200 dollars total", "hourly rate $20-$30 per week",
  "hourly rate 50 dollars per week", "hourly rate $50--$60", "hourly rate $75-$50", "hourly rate .50 dollars",
  "no hourly rate $50", "daily rate $100 and hourly rate $50", "50 dollars per hour to 60 dollars",
  "hourly rate starts at $50/day", "no hourly rate starts at $50",
])("a refused, conflicting or malformed rate is not a positive offer: %s", rate => {
  const draft = parseGigPosting(rate);
  expect(draft.rateConflict).toBe(true);
  expect(draft.rateMinCents).toBeUndefined();
  expect(draft.rateMaxCents).toBeUndefined();
});

test.each([
  "budget 20 dollars for gas, pay 30 dollars hourly",
  "30 dollars hourly plus 10 dollars for gas",
])("a unitless dollar amount without a leading rate unit keeps the suffix rate: %s", rate => {
  expect(parseGigPosting(rate)).toMatchObject({ rateUnit: "hourly", rateMinCents: 3000, rateMaxCents: 3000 });
  expect(parseGigPosting(rate).rateConflict).toBeUndefined();
});
