import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a gig rate said as 'an hour' / 'per hr' / 'a day' keeps its unit", () => {
  expect(parseGigPosting("post a gig for a photographer, $20 an hour, remote"))
    .toMatchObject({ rateUnit: "hourly", rateMinCents: 2000, rateMaxCents: 2000 });
  expect(parseGigPosting("post a gig for a mover, $50 per hr, onsite"))
    .toMatchObject({ rateUnit: "hourly", rateMinCents: 5000 });
  expect(parseGigPosting("post a gig for a bartender, $200 a day, onsite"))
    .toMatchObject({ rateUnit: "daily", rateMinCents: 20000 });
  expect(parseGigPosting("post a gig for a photographer, $25-$30 an hour, remote"))
    .toMatchObject({ rateUnit: "hourly", rateMinCents: 2500, rateMaxCents: 3000 });
});

test("rate forms that already read right are unchanged", () => {
  expect(parseGigPosting("post a gig for a photographer, $50/hour, remote"))
    .toMatchObject({ rateUnit: "hourly", rateMinCents: 5000 });
  expect(parseGigPosting("post a gig for a bartender, $200/day, onsite"))
    .toMatchObject({ rateUnit: "daily", rateMinCents: 20000 });
  expect(parseGigPosting("post a gig for a designer, $500 flat, remote"))
    .toMatchObject({ rateUnit: "fixed", rateMinCents: 50000 });
  expect(parseGigPosting("post a gig for a bartender, $200 a daytime event, onsite"))
    .toMatchObject({ rateUnit: "fixed", rateMinCents: 20000 });
});
