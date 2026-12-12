import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (rate: string) => parseGigPosting("post a gig: need a photographer in Brooklyn, " + rate);

test("a weekly or monthly rate is a conflict, not a fixed rate", () => {
  for (const rate of ["$500/week", "$500 per week", "$500 weekly", "$500 a week", "$500 per wk", "$500 a wk", "$2,000/month", "$2000 per month", "$2000 monthly", "$2000 per mo", "$2000 each mo", "$400-$500/week", "weekly rate $500", "monthly rate: $2000"]) {
    const draft = gig(rate);
    expect(draft.rateConflict, rate).toBe(true);
    expect(draft.rateUnit, rate).toBeUndefined();
    expect(draft.rateMinCents, rate).toBeUndefined();
  }
});

test("supported rate units and payout cadence are unchanged", () => {
  expect(gig("$50/hr")).toMatchObject({ rateUnit: "hourly", rateMinCents: 5000 });
  expect(gig("$400/day")).toMatchObject({ rateUnit: "daily", rateMinCents: 40000 });
  expect(gig("$500 flat")).toMatchObject({ rateUnit: "fixed", rateMinCents: 50000 });
  expect(gig("$500")).toMatchObject({ rateUnit: "fixed", rateMinCents: 50000 });
  expect(gig("$50/hr, paid weekly")).toMatchObject({ rateUnit: "hourly", rateMinCents: 5000 });
});

test("other unsupported cadences are conflicts too, not fixed rates", () => {
  for (const rate of ["$60,000/year", "$5,000 per year", "$1,200/yr", "$500 annually", "$500 per annum", "$500 per fortnight", "$500 fortnightly", "$500 semi-monthly", "$500 quarterly", "yearly rate $60000", "quarterly rate: $500"]) {
    const draft = gig(rate);
    expect(draft.rateConflict, rate).toBe(true);
    expect(draft.rateUnit, rate).toBeUndefined();
    expect(draft.rateMinCents, rate).toBeUndefined();
  }
});
