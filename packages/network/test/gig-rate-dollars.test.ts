import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

// A gig rate stated as "50 dollars per hour" is the same rate as "$50/hr",
// which already parses; requiring the dollar sign drops the stated rate and
// the poster is asked for a rate they already gave.
test("a gig rate in spelled-out dollars reads like the dollar-sign form", () => {
  const hourly = parseGigPosting("post a gig: need a mover in Brooklyn, 50 dollars per hour");
  expect(hourly.rateUnit).toBe("hourly");
  expect(hourly.rateMinCents).toBe(5000);
  expect(hourly.rateMaxCents).toBe(5000);
  const range = parseGigPosting("post a gig: need a mover in Brooklyn, 50-60 dollars per hour");
  expect(range.rateUnit).toBe("hourly");
  expect(range.rateMinCents).toBe(5000);
  expect(range.rateMaxCents).toBe(6000);
  const daily = parseGigPosting("post a gig: need a mover in Brooklyn, 300 dollars a day");
  expect(daily.rateUnit).toBe("daily");
  expect(daily.rateMinCents).toBe(30000);
});

test("a work duration stays separate from a rate or a repeated-unit range", () => {
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, 3-4 hours, 50.50 to 60.75 dollars an hour"))
    .toMatchObject({ rateUnit: "hourly", rateMinCents: 5050, rateMaxCents: 6075 });
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, 50 dollars per hour to 75 dollars hourly"))
    .toMatchObject({ rateUnit: "hourly", rateMinCents: 5000, rateMaxCents: 7500 });
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, 50 dollars per hour - 4 hours"))
    .toMatchObject({ rateUnit: "hourly", rateMinCents: 5000, rateMaxCents: 5000 });
});

test.each([
  ".50 dollars per hour", "-50 dollars per hour", "1/50 dollars per hour", "50--60 dollars per hour",
  "100-90-150 dollars per hour", "50-60.999 dollars per hour", "1,2345 dollars fixed",
  "75-50 dollars per hour", "50 dollars per hour to 100 dollars per day",
])("a malformed rate does not supply a partial amount: %s", rate => {
  const draft = parseGigPosting("post a gig: need a mover in Brooklyn, " + rate);
  expect(draft.rateConflict).toBe(true);
  expect(draft.rateMinCents).toBeUndefined();
  expect(draft.rateMaxCents).toBeUndefined();
});

test("existing gig rates are unchanged", () => {
  const signed = parseGigPosting("post a gig: need a mover in Brooklyn $50/hr");
  expect(signed.rateUnit).toBe("hourly");
  expect(signed.rateMinCents).toBe(5000);
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, 50 dollars").rateMinCents).toBeUndefined();
  expect(parseGigPosting("post a gig: need a mover in Brooklyn").rateMinCents).toBeUndefined();
});
