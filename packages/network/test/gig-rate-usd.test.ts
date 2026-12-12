import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a gig rate stated in USD reads like the dollar form", () => {
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, USD 50/hr")).toMatchObject({ rateUnit: "hourly", rateMinCents: 5000 });
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, 50 USD per hour")).toMatchObject({ rateUnit: "hourly", rateMinCents: 5000 });
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, USD 300/day")).toMatchObject({ rateUnit: "daily", rateMinCents: 30000 });
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, 500 USD flat")).toMatchObject({ rateUnit: "fixed", rateMinCents: 50000 });
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, USD 50-60/hr")).toMatchObject({ rateUnit: "hourly", rateMinCents: 5000, rateMaxCents: 6000 });
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, 50-60 USD per hour")).toMatchObject({ rateUnit: "hourly", rateMinCents: 5000, rateMaxCents: 6000 });
});

test("bare amounts and other currencies invent no rate", () => {
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, 500 USD").rateMinCents).toBeUndefined();
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, EUR 50/hr").rateMinCents).toBeUndefined();
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr")).toMatchObject({ rateUnit: "hourly", rateMinCents: 5000 });
});
