import { expect, test } from "vitest";
import { classify } from "../src/classify.ts";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a furrier gig starts intake like a tailor/stylist gig", () => {
  expect(isGigCommand("need a furrier in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 furriers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two furriers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need a furrier?")).toBe(false);
});

test("counted furrier roles read as slots with the creative category", () => {
  expect(parseGigPosting("post a gig: need 2 furriers in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need two furriers in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("need a furrier in Brooklyn, $50/hr")).toMatchObject({ category: "creative" });
  expect(parseGigPosting("need 2 furriers in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "creative" });
});

test("a furrier offering services reads as a natural gig offering", () => {
  expect(parseNaturalGigIntent("I'm a furrier offering fur coat repair")).toMatchObject({
    side: "offering",
    category: "creative",
  });
  expect(classify("I'm a furrier offering fur coat repair").desireId).toBe("offer_local_service");
});
