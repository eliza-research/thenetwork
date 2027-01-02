import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

// A rate the poster ruled out is not the posting's rate: the rate they
// actually state wins, and a posting whose only rate is refused has none.
test("a gig rate the poster refused is not saved as the gig rate", () => {
  expect(parseGigPosting("post a gig: mover in Brooklyn, $50/hr won't work, $30/hr"))
    .toMatchObject({ rateUnit: "hourly", rateMinCents: 3000, rateMaxCents: 3000 });
  expect(parseGigPosting("post a gig: mover in Brooklyn, not $50/hr, $30/hr"))
    .toMatchObject({ rateUnit: "hourly", rateMinCents: 3000, rateMaxCents: 3000 });
  expect(parseGigPosting("post a gig: mover, $50-$60/hr won't work, $30/hr"))
    .toMatchObject({ rateUnit: "hourly", rateMinCents: 3000, rateMaxCents: 3000 });
  expect(parseGigPosting("post a gig: mover, 50 dollars per hour won't work, 30 dollars per hour"))
    .toMatchObject({ rateUnit: "hourly", rateMinCents: 3000, rateMaxCents: 3000 });
  expect(parseGigPosting("post a gig: mover, $50/hr is not an option, $30/hr"))
    .toMatchObject({ rateUnit: "hourly", rateMinCents: 3000, rateMaxCents: 3000 });
});

test("a posting whose only rate is refused has no rate, plain rates unchanged", () => {
  const refused = parseGigPosting("post a gig: mover, $50/hr won't work");
  expect(refused.rateMinCents).toBeUndefined();
  expect(refused.rateConflict).toBeUndefined();
  expect(parseGigPosting("post a gig: mover in Brooklyn, $50/hr"))
    .toMatchObject({ rateUnit: "hourly", rateMinCents: 5000, rateMaxCents: 5000 });
});
