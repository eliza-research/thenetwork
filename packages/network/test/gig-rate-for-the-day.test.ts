import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (rate: string) => parseGigPosting("post a gig: need a photographer in Brooklyn, " + rate);

test("a gig rate for the day or the hour reads at that unit", () => {
  expect(gig("$50 for the day")).toMatchObject({ rateUnit: "daily", rateMinCents: 5000, rateMaxCents: 5000 });
  expect(gig("$50 for a day")).toMatchObject({ rateUnit: "daily", rateMinCents: 5000, rateMaxCents: 5000 });
  expect(gig("$50 for the whole day")).toMatchObject({ rateUnit: "daily", rateMinCents: 5000, rateMaxCents: 5000 });
  expect(gig("$50-$60 for the day")).toMatchObject({ rateUnit: "daily", rateMinCents: 5000, rateMaxCents: 6000 });
  expect(gig("$50 for the hour")).toMatchObject({ rateUnit: "hourly", rateMinCents: 5000, rateMaxCents: 5000 });
  expect(gig("$50 for an hour")).toMatchObject({ rateUnit: "hourly", rateMinCents: 5000, rateMaxCents: 5000 });
  expect(gig("$50 for every day")).toMatchObject({ rateUnit: "daily", rateMinCents: 5000, rateMaxCents: 5000 });
  expect(gig("$50 for every hour")).toMatchObject({ rateUnit: "hourly", rateMinCents: 5000, rateMaxCents: 5000 });
  expect(gig("$1k for the day")).toMatchObject({ rateUnit: "daily", rateMinCents: 100000, rateMaxCents: 100000 });
  expect(gig("$50 for a whole day")).toMatchObject({ rateUnit: "daily", rateMinCents: 5000, rateMaxCents: 5000 });
  expect(gig("50 dollars for the day")).toMatchObject({ rateUnit: "daily", rateMinCents: 5000, rateMaxCents: 5000 });
  expect(gig("50-60 dollars for the day")).toMatchObject({ rateUnit: "daily", rateMinCents: 5000, rateMaxCents: 6000 });
});

test("existing gig rates are unchanged", () => {
  expect(gig("$50 per day")).toMatchObject({ rateUnit: "daily", rateMinCents: 5000 });
  expect(gig("$200 for the job")).toMatchObject({ rateUnit: "fixed", rateMinCents: 20000 });
  expect(gig("$50 for the weekend")).toMatchObject({ rateUnit: "fixed", rateMinCents: 5000 });
  expect(gig("$50 for two days")).toMatchObject({ rateUnit: "fixed", rateMinCents: 5000 });
});
