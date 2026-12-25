import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

// A gig rate stated as "50 bucks per hour" is the same rate as
// "50 dollars per hour", which already parses; requiring the word
// "dollars" drops the stated rate and the poster is asked for a rate
// they already gave.
test("a gig rate in bucks reads like the dollars form", () => {
  const hourly = parseGigPosting("post a gig: need a mover in Brooklyn, 50 bucks per hour");
  expect(hourly.rateUnit).toBe("hourly");
  expect(hourly.rateMinCents).toBe(5000);
  expect(hourly.rateMaxCents).toBe(5000);
  const range = parseGigPosting("post a gig: need a mover in Brooklyn, 50-60 bucks per hour");
  expect(range.rateUnit).toBe("hourly");
  expect(range.rateMinCents).toBe(5000);
  expect(range.rateMaxCents).toBe(6000);
  const daily = parseGigPosting("post a gig: need a mover in Brooklyn, 300 bucks a day");
  expect(daily.rateUnit).toBe("daily");
  expect(daily.rateMinCents).toBe(30000);
  const repeated = parseGigPosting("post a gig: need a mover in Brooklyn, 50 bucks per hour to 75 bucks hourly");
  expect(repeated).toMatchObject({ rateUnit: "hourly", rateMinCents: 5000, rateMaxCents: 7500 });
});

test.each([
  "-50 bucks per hour", "75-50 bucks per hour", "50 bucks per hour to 100 bucks per day",
])("a malformed bucks rate does not supply a partial amount: %s", rate => {
  const draft = parseGigPosting("post a gig: need a mover in Brooklyn, " + rate);
  expect(draft.rateConflict).toBe(true);
  expect(draft.rateMinCents).toBeUndefined();
  expect(draft.rateMaxCents).toBeUndefined();
});

test("a gig rate in bucks with a slash unit reads like the per-hour form", () => {
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, 50 bucks/hr")).toMatchObject({ rateUnit: "hourly", rateMinCents: 5000, rateMaxCents: 5000 });
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, 50-60 bucks/hr")).toMatchObject({ rateUnit: "hourly", rateMinCents: 5000, rateMaxCents: 6000 });
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, 50 bucks/hr to 75 bucks hourly")).toMatchObject({ rateUnit: "hourly", rateMinCents: 5000, rateMaxCents: 7500 });
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, 300 bucks/day")).toMatchObject({ rateUnit: "daily", rateMinCents: 30000, rateMaxCents: 30000 });
});

test("existing gig rates are unchanged", () => {
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, 50 dollars per hour"))
    .toMatchObject({ rateUnit: "hourly", rateMinCents: 5000, rateMaxCents: 5000 });
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, 50 bucks").rateMinCents).toBeUndefined();
  expect(parseGigPosting("post a gig: need a mover in Brooklyn").rateMinCents).toBeUndefined();
});
