import { expect, test } from "vitest";
import { classify } from "../src/classify.ts";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a drover gig starts intake like a mover gig", () => {
  expect(isGigCommand("need a drover in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 drovers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two drovers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need a drover in Brooklyn?")).toBe(false);
});

test("counted drover roles read as slots with the labor_moving category", () => {
  expect(parseGigPosting("post a gig: need 2 drovers in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "labor_moving" });
  expect(parseGigPosting("post a gig: need two drovers in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "labor_moving" });
  expect(parseGigPosting("need a drover in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving" });
  expect(parseGigPosting("post a gig: need droving in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("refused or audience drovers do not supply the category", () => {
  expect(parseGigPosting("post a gig: no drovers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a tutor for drovers").category).toBe("tutoring");
});

test("a drover offering services reads as a natural gig offering", () => {
  expect(parseNaturalGigIntent("I'm a drover offering livestock herding in Brooklyn")).toMatchObject({
    side: "offering",
    category: "labor_moving",
  });
  expect(classify("I'm a drover offering livestock herding in Brooklyn").desireId).toBe("offer_local_service");
});
