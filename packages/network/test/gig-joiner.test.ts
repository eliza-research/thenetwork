import { expect, test } from "vitest";
import { classify } from "../src/classify.ts";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a joiner gig starts intake like a carpenter/painter gig", () => {
  expect(isGigCommand("need a joiner in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 joiners in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two joiners in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need a joiner?")).toBe(false);
});

test("counted joiner roles read as slots with the labor_moving category", () => {
  expect(parseGigPosting("post a gig: need 2 joiners in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need two joiners in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("need a joiner in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving" });
  expect(parseGigPosting("need 2 joiners in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "labor_moving" });
});

test("a joiner offering services reads as a natural gig offering", () => {
  expect(parseNaturalGigIntent("I'm a joiner offering custom cabinets")).toMatchObject({
    side: "offering",
    category: "labor_moving",
  });
  expect(classify("I'm a joiner offering custom cabinets").desireId).toBe("offer_local_service");
});
