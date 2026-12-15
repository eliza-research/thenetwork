import { expect, test } from "vitest";
import { classify } from "../src/classify.ts";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a fuller gig starts intake like a stylist gig", () => {
  expect(isGigCommand("need a fuller in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 fullers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two fullers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need a fuller in Brooklyn?")).toBe(false);
});

test("counted fuller roles read as slots with the creative category", () => {
  expect(parseGigPosting("post a gig: need 2 fullers in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "creative" });
  expect(parseGigPosting("post a gig: need two fullers in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "creative" });
  expect(parseGigPosting("need a fuller in Brooklyn, $50/hr")).toMatchObject({ category: "creative" });
  expect(parseGigPosting("post a gig: need fulling in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a stylist in Brooklyn, $50/hr").category).toBe("creative");
});

test("the adjective fuller does not start a gig or supply the category", () => {
  expect(isGigCommand("need a fuller picture of the budget")).toBe(false);
  expect(parseGigPosting("need a fuller picture of the budget").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no fullers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a tutor for fullers").category).toBe("tutoring");
});

test("a fuller offering services reads as a natural gig offering", () => {
  expect(parseNaturalGigIntent("I'm a fuller offering cloth fulling in Brooklyn")).toMatchObject({
    side: "offering",
    category: "creative",
  });
  expect(classify("I'm a fuller offering cloth fulling in Brooklyn").desireId).toBe("offer_local_service");
});
