import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (rate: string) => parseGigPosting("post a gig: need a photographer in Brooklyn, " + rate);

test("a spelled gig rate with a lead or bare unit reads at that unit", () => {
  expect(gig("hourly rate fifty dollars")).toMatchObject({ rateUnit: "hourly", rateMinCents: 5000, rateMaxCents: 5000 });
  expect(gig("hourly rate is fifty dollars")).toMatchObject({ rateUnit: "hourly", rateMinCents: 5000 });
  expect(gig("daily rate two hundred dollars")).toMatchObject({ rateUnit: "daily", rateMinCents: 20000 });
  expect(gig("flat rate fifty dollars")).toMatchObject({ rateUnit: "fixed", rateMinCents: 5000 });
  expect(gig("fifty an hour")).toMatchObject({ rateUnit: "hourly", rateMinCents: 5000 });
  expect(gig("fifty per hour")).toMatchObject({ rateUnit: "hourly", rateMinCents: 5000 });
  expect(gig("two hundred a day")).toMatchObject({ rateUnit: "daily", rateMinCents: 20000 });
  expect(gig("fifty to sixty an hour")).toMatchObject({ rateUnit: "hourly", rateMinCents: 5000, rateMaxCents: 6000 });
});

test("existing gig rates and spelled non-rates are unchanged", () => {
  expect(gig("hourly rate $50")).toMatchObject({ rateUnit: "hourly", rateMinCents: 5000 });
  expect(gig("hourly rate 50 dollars")).toMatchObject({ rateUnit: "hourly", rateMinCents: 5000 });
  expect(gig("fifty people").rateUnit).toBeUndefined();
  expect(gig("fifty dollars").rateUnit).toBeUndefined();
  expect(gig("fifty an hour, sixty an hour").rateConflict).toBe(true);
});
