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

test("existing gig rates are unchanged", () => {
  const signed = parseGigPosting("post a gig: need a mover in Brooklyn $50/hr");
  expect(signed.rateUnit).toBe("hourly");
  expect(signed.rateMinCents).toBe(5000);
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, 50 dollars").rateMinCents).toBeUndefined();
  expect(parseGigPosting("post a gig: need a mover in Brooklyn").rateMinCents).toBeUndefined();
});
