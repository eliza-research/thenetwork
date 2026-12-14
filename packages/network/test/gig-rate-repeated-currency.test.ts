import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

// A gig rate range that repeats the currency on both ends ("50 dollars to
// 60 dollars per hour") is the same rate as "$50 to $60 per hour", which
// already parses; requiring the unit after the first amount dropped the
// stated range and the poster was asked for a rate they already gave.
test("a gig rate range with the currency repeated reads like the dollar-sign form", () => {
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, 50 dollars to 60 dollars per hour"))
    .toMatchObject({ rateUnit: "hourly", rateMinCents: 5000, rateMaxCents: 6000 });
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, 50 bucks - 60 bucks per hour"))
    .toMatchObject({ rateUnit: "hourly", rateMinCents: 5000, rateMaxCents: 6000 });
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, hourly rate 50 dollars to 60 dollars"))
    .toMatchObject({ rateUnit: "hourly", rateMinCents: 5000, rateMaxCents: 6000 });
});

test("a reversed repeated-currency range does not supply a partial amount", () => {
  const draft = parseGigPosting("post a gig: need a mover in Brooklyn, 75 dollars to 50 dollars per hour");
  expect(draft.rateConflict).toBe(true);
  expect(draft.rateMinCents).toBeUndefined();
  expect(draft.rateMaxCents).toBeUndefined();
});

test("existing gig rates are unchanged", () => {
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, 50 dollars per hour to 75 dollars hourly"))
    .toMatchObject({ rateUnit: "hourly", rateMinCents: 5000, rateMaxCents: 7500 });
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, 50 dollars per hour - 4 hours"))
    .toMatchObject({ rateUnit: "hourly", rateMinCents: 5000, rateMaxCents: 5000 });
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, 50 dollars").rateMinCents).toBeUndefined();
});
