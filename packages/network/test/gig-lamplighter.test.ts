import { expect, test } from "vitest";
import { classify } from "../src/classify.ts";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a lamplighter gig starts intake like a handyman gig", () => {
  expect(isGigCommand("need a lamplighter in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 lamplighters in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two lamplighters in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need a lamplighter in Brooklyn?")).toBe(false);
});

test("counted lamplighter roles read as slots with the labor_moving category", () => {
  expect(parseGigPosting("post a gig: need 2 lamplighters in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "labor_moving" });
  expect(parseGigPosting("post a gig: need two lamplighters in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "labor_moving" });
  expect(parseGigPosting("need a lamplighter in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving" });
  expect(parseGigPosting("post a gig: need a handyman in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("refused or audience lamplighters do not supply the category", () => {
  expect(parseGigPosting("post a gig: no lamplighters needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a tutor for lamplighters").category).toBe("tutoring");
});

test("a lamplighter offering services reads as a natural gig offering", () => {
  expect(parseNaturalGigIntent("I'm a lamplighter offering lamp lighting in Brooklyn")).toMatchObject({
    side: "offering",
    category: "labor_moving",
  });
  expect(classify("I'm a lamplighter offering lamp lighting in Brooklyn").desireId).toBe("offer_local_service");
});
