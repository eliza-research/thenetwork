import { describe, expect, it, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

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

test("existing gig rates are unchanged", () => {
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, 50 dollars per hour"))
    .toMatchObject({ rateUnit: "hourly", rateMinCents: 5000, rateMaxCents: 5000 });
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, 50 bucks").rateMinCents).toBeUndefined();
  expect(parseGigPosting("post a gig: need a mover in Brooklyn").rateMinCents).toBeUndefined();
});

test("a negated gig skill is not saved as a wanted skill", () => {
  expect(parseGigPosting("need a mover in Brooklyn, no bartending, $50/hr").skills ?? []).toEqual([]);
  expect(parseGigPosting("need a photographer in Brooklyn, no video, $50/hr").skills).toEqual(["photography"]);
  expect(parseGigPosting("need a mover in Brooklyn, bartending not needed, $50/hr").skills ?? []).toEqual([]);
  expect(parseGigPosting("need a photographer in Brooklyn, no need for video, $50/hr").skills).toEqual(["photography"]);
  expect(parseGigPosting("need a photographer in Brooklyn, doesn't need video, $50/hr").skills).toEqual(["photography"]);
  expect(parseGigPosting("need a photographer in Brooklyn, don’t need video, $50/hr").skills).toEqual(["photography"]);
});

test("a stated gig skill is unchanged", () => {
  expect(parseGigPosting("need a bartender in Brooklyn, $50/hr").skills).toEqual(["bartending"]);
  expect(parseGigPosting("need a mover in Brooklyn with bartending experience, $50/hr").skills).toEqual(["bartending"]);
});

describe("gig within a day turnaround", () => {
  it("reads within a day like within 24 hours", () => {
    expect(parseGigPosting("need a mover in Brooklyn, $50/hr, within a day").turnaround).toBe("48h");
    expect(parseGigPosting("need a mover in Brooklyn, $50/hr, within one day").turnaround).toBe("48h");
    expect(parseGigPosting("need a mover in Brooklyn, $50/hr, in 1 day").turnaround).toBe("48h");
    expect(parseGigPosting("need a mover in Brooklyn, $50/hr, within 24 hours").turnaround).toBe("48h");
  });

  it("does not read a payment deadline or a week as the turnaround", () => {
    expect(parseGigPosting("need a mover in Brooklyn, $50/hr, pay within a day").turnaround).toBeUndefined();
    expect(parseGigPosting("need a mover in Brooklyn, $50/hr, within a week").turnaround).toBeUndefined();
  });
});

test("skill qualifiers and response deadlines are distinct from work requirements", () => {
  expect(parseGigPosting("need a mover, Python experience is not required, $50/hr").skills).toBeUndefined();
  expect(parseGigPosting("need a mover, Python not needed but Python welcome, $50/hr").skills).toEqual(["python"]);
  expect(parseGigPosting("need a mover, pay within one day, work Saturday").turnaround).toBe("this_week");
});
