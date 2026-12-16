import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (rate: string) => parseGigPosting("post a gig: need a photographer in Brooklyn, " + rate);

test("a bare gig rate with its unit word reads at that unit", () => {
  expect(gig("200 flat")).toMatchObject({ rateUnit: "fixed", rateMinCents: 20000, rateMaxCents: 20000 });
  expect(gig("50 hourly")).toMatchObject({ rateUnit: "hourly", rateMinCents: 5000, rateMaxCents: 5000 });
  expect(gig("200 daily")).toMatchObject({ rateUnit: "daily", rateMinCents: 20000, rateMaxCents: 20000 });
  expect(gig("50-60 hourly")).toMatchObject({ rateUnit: "hourly", rateMinCents: 5000, rateMaxCents: 6000 });
  expect(gig("50 to 60 hourly")).toMatchObject({ rateUnit: "hourly", rateMinCents: 5000, rateMaxCents: 6000 });
  expect(gig("200 flat fee")).toMatchObject({ rateUnit: "fixed", rateMinCents: 20000, rateMaxCents: 20000 });
});

test("existing gig rates are unchanged, and a second bare rate is a conflict", () => {
  expect(gig("$200 flat")).toMatchObject({ rateUnit: "fixed", rateMinCents: 20000 });
  expect(gig("$50 hourly")).toMatchObject({ rateUnit: "hourly", rateMinCents: 5000 });
  expect(gig("50 dollars hourly")).toMatchObject({ rateUnit: "hourly", rateMinCents: 5000 });
  expect(gig("need 50 hourly workers").rateMinCents).toBeUndefined();
  expect(gig("50 hourly, or 60 hourly").rateConflict).toBe(true);
  expect(gig("200 flat, 2 daily briefings included")).toMatchObject({ rateUnit: "fixed", rateMinCents: 20000, rateMaxCents: 20000 });
  expect(gig("200 flat, 2 daily briefings included").rateConflict).toBeUndefined();
  expect(gig("60-50 hourly").rateConflict).toBe(true);
});
