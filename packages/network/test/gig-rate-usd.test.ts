import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a gig rate stated in USD reads like the dollar form", () => {
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, USD 50/hr")).toMatchObject({ rateUnit: "hourly", rateMinCents: 5000 });
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, 50 USD per hour")).toMatchObject({ rateUnit: "hourly", rateMinCents: 5000 });
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, USD 300/day")).toMatchObject({ rateUnit: "daily", rateMinCents: 30000 });
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, 500 USD flat")).toMatchObject({ rateUnit: "fixed", rateMinCents: 50000 });
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, USD 50-60/hr")).toMatchObject({ rateUnit: "hourly", rateMinCents: 5000, rateMaxCents: 6000 });
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, 50-60 USD per hour")).toMatchObject({ rateUnit: "hourly", rateMinCents: 5000, rateMaxCents: 6000 });
  expect(parseGigPosting("USD 50k flat")).toMatchObject({ rateUnit: "fixed", rateMinCents: 5000000 });
  expect(parseGigPosting("50k USD flat")).toMatchObject({ rateUnit: "fixed", rateMinCents: 5000000 });
});

test("bare amounts and other currencies invent no rate", () => {
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, 500 USD").rateMinCents).toBeUndefined();
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, EUR 50/hr").rateMinCents).toBeUndefined();
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr")).toMatchObject({ rateUnit: "hourly", rateMinCents: 5000 });
});

test("USD preserves leading units, repeated currencies and shift durations", () => {
  expect(parseGigPosting("hourly rate USD 20 - 40 hours a week"))
    .toMatchObject({ rateUnit: "hourly", rateMinCents: 2000, rateMaxCents: 2000 });
  expect(parseGigPosting("USD 50/hr to USD 75/hr"))
    .toMatchObject({ rateUnit: "hourly", rateMinCents: 5000, rateMaxCents: 7500 });
  expect(parseGigPosting("50 USD per hour - 60 USD hourly"))
    .toMatchObject({ rateUnit: "hourly", rateMinCents: 5000, rateMaxCents: 6000 });
  expect(parseGigPosting("USD 50 to $60/hr"))
    .toMatchObject({ rateUnit: "hourly", rateMinCents: 5000, rateMaxCents: 6000 });
  expect(parseGigPosting("daily rate 300 USD"))
    .toMatchObject({ rateUnit: "daily", rateMinCents: 30000, rateMaxCents: 30000 });
});

test.each([
  "daily rate USD 200/hour", "hourly rate 250 USD per day", "no hourly rate USD 50",
  "not USD 100/day", "USD 50/hr or $300/day", "50 USD/hour to 300 USD/day", "USD 50/hr and USD 70/hr",
  "USD 50--60/hr", "USD 70-50/hr", ".50 USD per hour", "100-90-150 USD per hour",
  "USD 50/hr or USD 60/hr", "USD 50/hr or 60 dollars per hour", "not USD 50/hr, USD 60/hr",
])("does not extract a partial or conflicting USD rate from %s", rate => {
  const draft = parseGigPosting(rate);
  expect(draft.rateConflict).toBe(true);
  expect(draft.rateMinCents).toBeUndefined();
  expect(draft.rateMaxCents).toBeUndefined();
});
