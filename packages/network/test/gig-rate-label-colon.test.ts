import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (rate: string) => parseGigPosting("post a gig: need a photographer in Brooklyn, " + rate);

test("a unit label before the amount reads as that unit", () => {
  expect(gig("hourly: $50")).toMatchObject({ rateUnit: "hourly", rateMinCents: 5000, rateMaxCents: 5000 });
  expect(gig("daily: $200")).toMatchObject({ rateUnit: "daily", rateMinCents: 20000 });
  expect(gig("flat: $200")).toMatchObject({ rateUnit: "fixed", rateMinCents: 20000 });
  expect(gig("pay is hourly: $50")).toMatchObject({ rateUnit: "hourly", rateMinCents: 5000 });
});

test("existing gig rate leads are unchanged", () => {
  expect(gig("hourly rate $50")).toMatchObject({ rateUnit: "hourly", rateMinCents: 5000 });
  expect(gig("hourly rate: $50")).toMatchObject({ rateUnit: "hourly", rateMinCents: 5000 });
  expect(gig("$50/hr")).toMatchObject({ rateUnit: "hourly", rateMinCents: 5000 });
  expect(gig("$200")).toMatchObject({ rateUnit: "fixed", rateMinCents: 20000 });
});

test("the label arm accepts the rate arm qualifiers and pay or dash separators", () => {
  expect(gig("hourly: around $50")).toMatchObject({ rateUnit: "hourly", rateMinCents: 5000 });
  expect(gig("hourly pay: $50")).toMatchObject({ rateUnit: "hourly", rateMinCents: 5000 });
  expect(gig("hourly wage: $50")).toMatchObject({ rateUnit: "hourly", rateMinCents: 5000 });
  expect(gig("hourly - $50")).toMatchObject({ rateUnit: "hourly", rateMinCents: 5000 });
  expect(gig("hourly: starting at $50")).toMatchObject({ rateUnit: "hourly", rateMinCents: 5000 });
  expect(gig("daily: around $200")).toMatchObject({ rateUnit: "daily", rateMinCents: 20000 });
});
