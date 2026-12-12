import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (rate: string) => parseGigPosting("post a gig: need a photographer in Brooklyn, " + rate);

test("a gig rate in bucks reads like the same rate in dollars", () => {
  expect(gig("50 bucks an hour")).toMatchObject({ rateUnit: "hourly", rateMinCents: 5000, rateMaxCents: 5000 });
  expect(gig("$50 bucks an hour")).toMatchObject({ rateUnit: "hourly", rateMinCents: 5000 });
  expect(gig("200 bucks flat")).toMatchObject({ rateUnit: "fixed", rateMinCents: 20000 });
  expect(gig("$50 bucks flat")).toMatchObject({ rateUnit: "fixed", rateMinCents: 5000 });
  expect(gig("50-60 bucks an hour")).toMatchObject({ rateUnit: "hourly", rateMinCents: 5000, rateMaxCents: 6000 });
});

test("existing gig rates and non-rates are unchanged", () => {
  expect(gig("50 dollars an hour")).toMatchObject({ rateUnit: "hourly", rateMinCents: 5000 });
  expect(gig("$50/hr")).toMatchObject({ rateUnit: "hourly", rateMinCents: 5000 });
  expect(gig("$50 bucks, plus $10 tip")).toMatchObject({ rateUnit: "fixed", rateMinCents: 5000 });
  expect(gig("50 bucks").rateUnit).toBeUndefined();
});
