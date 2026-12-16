import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

// "50 dollars each hour" states the same rate as "50 dollars per hour"
// and "$50/hr", which already parse. Without "each" in the unit grammar
// the spelled-out form carried no rate at all, and "$50 each hour" was
// misread as a $50 fixed rate, so the poster was asked for (or matched
// at) a rate other than the one they gave.
test("a gig rate stated with each hour/day reads like the per-hour form", () => {
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, 50 dollars each hour"))
    .toMatchObject({ rateUnit: "hourly", rateMinCents: 5000, rateMaxCents: 5000 });
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50 each hour"))
    .toMatchObject({ rateUnit: "hourly", rateMinCents: 5000, rateMaxCents: 5000 });
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, 50-60 bucks each hour"))
    .toMatchObject({ rateUnit: "hourly", rateMinCents: 5000, rateMaxCents: 6000 });
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, 300 dollars each day"))
    .toMatchObject({ rateUnit: "daily", rateMinCents: 30000, rateMaxCents: 30000 });
});

test("each without an hour/day unit is not a rate unit", () => {
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, 50 dollars each").rateMinCents)
    .toBeUndefined();
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50 each week").rateConflict)
    .toBe(true);
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, 50 dollars per hour"))
    .toMatchObject({ rateUnit: "hourly", rateMinCents: 5000, rateMaxCents: 5000 });
});
