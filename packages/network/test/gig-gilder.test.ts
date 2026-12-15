import { expect, test } from "vitest";
import { classify } from "../src/classify.ts";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a gilder gig starts intake like a tailor/stylist gig", () => {
  expect(isGigCommand("need a gilder in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 gilders in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two gilders in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need a gilder?")).toBe(false);
});

test("counted gilder roles read as slots with the creative category", () => {
  expect(parseGigPosting("post a gig: need 2 gilders in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need two gilders in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("need a gilder in Brooklyn, $50/hr")).toMatchObject({ category: "creative" });
  expect(parseGigPosting("need 2 gilders in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "creative" });
});

test("a gilder offering services reads as a natural gig offering", () => {
  expect(parseNaturalGigIntent("I'm a gilder offering gold leaf work")).toMatchObject({
    side: "offering",
    category: "creative",
  });
  expect(classify("I'm a gilder offering gold leaf work").desireId).toBe("offer_local_service");
});
