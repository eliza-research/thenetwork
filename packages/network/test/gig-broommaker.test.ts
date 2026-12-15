import { expect, test } from "vitest";
import { classify } from "../src/classify.ts";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a broommaker gig starts intake like a stylist gig", () => {
  expect(isGigCommand("need a broommaker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 broommakers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two broommakers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need a broommaker in Brooklyn?")).toBe(false);
});

test("counted broommaker roles read as slots with the creative category", () => {
  expect(parseGigPosting("post a gig: need 2 broommakers in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "creative" });
  expect(parseGigPosting("post a gig: need two broommakers in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "creative" });
  expect(parseGigPosting("need a broommaker in Brooklyn, $50/hr")).toMatchObject({ category: "creative" });
  expect(parseGigPosting("post a gig: need a stylist in Brooklyn, $50/hr").category).toBe("creative");
});

test("refused or audience broommakers do not supply the category", () => {
  expect(parseGigPosting("post a gig: no broommakers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a tutor for broommakers").category).toBe("tutoring");
});

test("a broommaker offering services reads as a natural gig offering", () => {
  expect(parseNaturalGigIntent("I'm a broommaker offering broom making in Brooklyn")).toMatchObject({
    side: "offering",
    category: "creative",
  });
  expect(classify("I'm a broommaker offering broom making in Brooklyn").desireId).toBe("offer_local_service");
});
