import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (rate: string) => parseGigPosting("post a gig: need a photographer in Brooklyn, " + rate);

test("a between gig rate reads as the range it states", () => {
  expect(gig("between $50 and $60 an hour")).toMatchObject({ rateUnit: "hourly", rateMinCents: 5000, rateMaxCents: 6000 });
  expect(gig("between $50 and $60 per day")).toMatchObject({ rateUnit: "daily", rateMinCents: 5000, rateMaxCents: 6000 });
  expect(gig("between $50 and $60 flat")).toMatchObject({ rateUnit: "fixed", rateMinCents: 5000, rateMaxCents: 6000 });
  expect(gig("between $50 and $60")).toMatchObject({ rateUnit: "fixed", rateMinCents: 5000, rateMaxCents: 6000 });
  expect(gig("between 50 and 60 dollars an hour")).toMatchObject({ rateUnit: "hourly", rateMinCents: 5000, rateMaxCents: 6000 });
});

test("existing gig rates are unchanged", () => {
  expect(gig("$50-$60 an hour")).toMatchObject({ rateUnit: "hourly", rateMinCents: 5000, rateMaxCents: 6000 });
  expect(gig("$50/hr")).toMatchObject({ rateUnit: "hourly", rateMinCents: 5000 });
  expect(gig("between $50 and $60 weekly")).toMatchObject({ rateUnit: "fixed", rateMinCents: 5000, rateMaxCents: 5000 });
});
