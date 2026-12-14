import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a bonus or expense amount is not the gig rate", () => {
  expect(parseGigPosting("need a mover in Brooklyn, $100 bonus, $50/hr")).toMatchObject({ rateUnit: "hourly", rateMinCents: 5000 });
  expect(parseGigPosting("need a mover in Brooklyn, materials $100, pay $50/hr")).toMatchObject({ rateUnit: "hourly", rateMinCents: 5000 });
  expect(parseGigPosting("need a mover in Brooklyn, parking $30, pay $50/hr")).toMatchObject({ rateUnit: "hourly", rateMinCents: 5000 });
});

test("a stated gig rate is unchanged", () => {
  expect(parseGigPosting("need a mover in Brooklyn, $50/hr, $100 bonus")).toMatchObject({ rateUnit: "hourly", rateMinCents: 5000 });
  expect(parseGigPosting("need a mover in Brooklyn, $200 fixed")).toMatchObject({ rateUnit: "fixed", rateMinCents: 20000 });
});

test("a deposit or fee amount is not the gig rate", () => {
  expect(parseGigPosting("need a mover in Brooklyn, $25 booking fee, $50/hr")).toMatchObject({ rateUnit: "hourly", rateMinCents: 5000 });
  expect(parseGigPosting("need a mover in Brooklyn, deposit $100, pay $50/hr")).toMatchObject({ rateUnit: "hourly", rateMinCents: 5000 });
});

test("amount-first expenses, gas, bonus label-first and bonus ranges are not the rate", () => {
  for (const lead of ["$30 parking", "$100 supplies", "$15 tolls", "$30 for parking", "gas $40", "$40 gas", "bonus $100", "bonus: $100", "$50-$100 bonus"]) {
    expect(parseGigPosting(`need a mover in Brooklyn, ${lead}, pay $50/hr`), lead).toMatchObject({ rateUnit: "hourly", rateMinCents: 5000 });
  }
});

test("a sole budget or flat-fee amount is still the gig rate", () => {
  expect(parseGigPosting("need a mover in Brooklyn, budget $300")).toMatchObject({ rateUnit: "fixed", rateMinCents: 30000 });
  expect(parseGigPosting("need a mover in Brooklyn, flat fee $200")).toMatchObject({ rateUnit: "fixed", rateMinCents: 20000 });
  expect(parseGigPosting("need a mover in Brooklyn, venue $200")).toMatchObject({ rateUnit: "fixed", rateMinCents: 20000 });
});
