import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a weekly or monthly gig rate is not saved as a fixed rate", () => {
  const weekly = parseGigPosting("need a cleaner in Brooklyn, $200 per week");
  expect(weekly.rateUnit).toBeUndefined();
  expect(weekly.rateMinCents).toBeUndefined();
  expect(weekly.rateConflict).toBe(true);
  const monthly = parseGigPosting("need a cleaner in Brooklyn, $800/month");
  expect(monthly.rateUnit).toBeUndefined();
  expect(monthly.rateConflict).toBe(true);
});

test("hourly, daily and fixed gig rates are unchanged", () => {
  expect(parseGigPosting("need a cleaner in Brooklyn, $25/hr")).toMatchObject({ rateUnit: "hourly", rateMinCents: 2500 });
  expect(parseGigPosting("need a cleaner in Brooklyn, $200 per day")).toMatchObject({ rateUnit: "daily", rateMinCents: 20000 });
  expect(parseGigPosting("need a cleaner in Brooklyn, $200 fixed")).toMatchObject({ rateUnit: "fixed", rateMinCents: 20000 });
});

test("each, biweekly, counted-span and for-the-period rates are not fixed", () => {
  for (const rate of ["$200 each week", "$800 each month", "$400 biweekly", "$400 bi-weekly", "$400 per 2 weeks", "$200 for the week", "$800 for the month", "$1000 per annum"]) {
    const d = parseGigPosting(`need a cleaner in Brooklyn, ${rate}`);
    expect(d.rateUnit, rate).toBeUndefined();
    expect(d.rateConflict, rate).toBe(true);
  }
});
