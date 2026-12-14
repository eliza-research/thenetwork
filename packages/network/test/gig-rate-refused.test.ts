import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a refused gig rate is not read as the gig rate", () => {
  for (const rate of ["not $50/hr, $75/hr", "instead of $50/hr, $75/hr", "no $50/hr, $75/hr",
    "not $50-$60/hr, $75/hr", "not 50 dollars per hour, 75 dollars per hour"]) {
    expect(parseGigPosting("post a gig: need a mover in Brooklyn, " + rate))
      .toMatchObject({ rateUnit: "hourly", rateMinCents: 7500, rateMaxCents: 7500 });
  }
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, not $50/hr").rateMinCents).toBeUndefined();
});

test("a stated gig rate is unchanged", () => {
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr"))
    .toMatchObject({ rateUnit: "hourly", rateMinCents: 5000, rateMaxCents: 5000 });
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, not only $50/hr, also lunch").rateMinCents).toBe(5000);
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $75/hr, not $50/hr").rateMinCents).toBe(7500);
});
