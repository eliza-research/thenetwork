import { expect, test } from "vitest";
import { classify } from "../src/classify.ts";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("an ostler gig starts intake like a handyman/mover gig", () => {
  expect(isGigCommand("need an ostler in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 ostlers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two ostlers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need an ostler?")).toBe(false);
});

test("counted ostler roles read as slots with the labor_moving category", () => {
  expect(parseGigPosting("post a gig: need 2 ostlers in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need two ostlers in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("need an ostler in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving" });
  expect(parseGigPosting("need 2 ostlers in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "labor_moving" });
});

test("an ostler offering services reads as a natural gig offering", () => {
  expect(parseNaturalGigIntent("I'm an ostler offering stable care")).toMatchObject({
    side: "offering",
    category: "labor_moving",
  });
  expect(classify("I'm an ostler offering stable care").desireId).toBe("offer_local_service");
});
