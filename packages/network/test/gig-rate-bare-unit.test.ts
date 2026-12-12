import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (rate: string) => parseGigPosting("post a gig: need a photographer in Brooklyn, " + rate);

test("a bare rate with a stated unit reads at that unit", () => {
  expect(gig("50/hr")).toMatchObject({ rateUnit: "hourly", rateMinCents: 5000, rateMaxCents: 5000 });
  expect(gig("50 per hour")).toMatchObject({ rateUnit: "hourly", rateMinCents: 5000 });
  expect(gig("50 an hour")).toMatchObject({ rateUnit: "hourly", rateMinCents: 5000 });
  expect(gig("200/day")).toMatchObject({ rateUnit: "daily", rateMinCents: 20000 });
  expect(gig("50-60/hr")).toMatchObject({ rateUnit: "hourly", rateMinCents: 5000, rateMaxCents: 6000 });
  expect(gig("50 to 60 per hour")).toMatchObject({ rateUnit: "hourly", rateMinCents: 5000, rateMaxCents: 6000 });
});

test("existing gig rates and non-rates are unchanged", () => {
  expect(gig("$50/hr")).toMatchObject({ rateUnit: "hourly", rateMinCents: 5000 });
  expect(gig("$200 flat")).toMatchObject({ rateUnit: "fixed", rateMinCents: 20000 });
  expect(gig("50/50 split").rateUnit).toBeUndefined();
  expect(gig("on 2026/01/01").rateUnit).toBeUndefined();
  expect(gig("50/hr to 60/hr").rateConflict).toBe(true);
});
