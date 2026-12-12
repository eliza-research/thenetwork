import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a gig rate unit stated before the amount is read", () => {
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, hourly rate $50")).toMatchObject({ rateUnit: "hourly", rateMinCents: 5000 });
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, daily rate $300")).toMatchObject({ rateUnit: "daily", rateMinCents: 30000 });
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, hourly rate $50-$60")).toMatchObject({ rateUnit: "hourly", rateMinCents: 5000, rateMaxCents: 6000 });
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, hourly rate is $50")).toMatchObject({ rateUnit: "hourly", rateMinCents: 5000 });
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, flat rate $500")).toMatchObject({ rateUnit: "fixed", rateMinCents: 50000 });
});

test("a conflicting unit is a conflict, and suffix controls are unchanged", () => {
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, hourly rate $50/day").rateConflict).toBe(true);
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr")).toMatchObject({ rateUnit: "hourly", rateMinCents: 5000 });
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $500 fixed")).toMatchObject({ rateUnit: "fixed", rateMinCents: 50000 });
});
