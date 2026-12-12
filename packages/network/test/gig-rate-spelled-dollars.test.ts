import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (rate: string) => parseGigPosting("post a gig: need a photographer in Brooklyn, " + rate);

test("a spelled dollar rate reads at its stated unit", () => {
  expect(gig("fifty dollars an hour")).toMatchObject({ rateUnit: "hourly", rateMinCents: 5000, rateMaxCents: 5000 });
  expect(gig("fifty dollars per hour")).toMatchObject({ rateUnit: "hourly", rateMinCents: 5000 });
  expect(gig("twenty-five dollars an hour")).toMatchObject({ rateUnit: "hourly", rateMinCents: 2500 });
  expect(gig("two hundred dollars a day")).toMatchObject({ rateUnit: "daily", rateMinCents: 20000 });
  expect(gig("a hundred dollars flat")).toMatchObject({ rateUnit: "fixed", rateMinCents: 10000 });
  expect(gig("fifty to sixty dollars an hour")).toMatchObject({ rateUnit: "hourly", rateMinCents: 5000, rateMaxCents: 6000 });
});

test("existing gig rates are unchanged", () => {
  expect(gig("50 dollars an hour")).toMatchObject({ rateUnit: "hourly", rateMinCents: 5000 });
  expect(gig("$50/hr")).toMatchObject({ rateUnit: "hourly", rateMinCents: 5000 });
  expect(gig("fifty people").rateUnit).toBeUndefined();
  expect(gig("fifty dollars an hour to sixty dollars an hour").rateConflict).toBe(true);
});
