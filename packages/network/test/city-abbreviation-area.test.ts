import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";
import { parsePosting } from "../src/jobs.ts";

test("a city abbreviation is read as the posting city", () => {
  expect(parsePosting("hiring a data analyst, $90k-$120k, hybrid in NYC, must have SQL")).toMatchObject({ area: "nyc", city: "nyc" });
  expect(parsePosting("hiring a data analyst, $90k-$120k, hybrid in SF, must have SQL")).toMatchObject({ area: "sf", city: "sf" });
  expect(parsePosting("hiring a data analyst, $90k-$120k, hybrid in LA, must have SQL")).toMatchObject({ area: "la", city: "la" });
});

test("a city abbreviation is read as the gig city", () => {
  expect(parseGigPosting("need a mover in NYC, $50/hr, Saturday")).toMatchObject({ area: "nyc", city: "nyc" });
  expect(parseGigPosting("need a mover in SF, $50/hr, Saturday")).toMatchObject({ area: "sf", city: "sf" });
});

test("a spelled-out city and an unknown place are unchanged", () => {
  expect(parsePosting("hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL")).toMatchObject({ area: "brooklyn", city: "nyc" });
  expect(parsePosting("hiring a data analyst, $90k-$120k, hybrid in Atlantis, must have SQL").area).toBe("");
});

test("a lower-case two-letter word that is not a place is not a city", () => {
  const draft = parsePosting("hiring an a la carte chef, hybrid, must have SQL");
  expect(draft.area).toBeUndefined();
  expect(draft.city).toBeUndefined();
  expect(parseGigPosting("need an a la carte chef, $50/hr, Saturday").area).toBeUndefined();
});

test("a lower-case city abbreviation after a place word is still the city", () => {
  expect(parsePosting("hiring a data analyst, $90k-$120k, hybrid in la, must have SQL")).toMatchObject({ area: "la", city: "la" });
  expect(parseGigPosting("need a mover in sf, $50/hr, Saturday")).toMatchObject({ area: "sf", city: "sf" });
});
