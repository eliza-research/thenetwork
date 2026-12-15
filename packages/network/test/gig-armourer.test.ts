import { expect, test } from "vitest";
import { classify } from "../src/classify.ts";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("an armourer gig starts intake like a stylist gig", () => {
  expect(isGigCommand("need an armourer in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need an armorer in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 armourers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two armourers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need an armourer in Brooklyn?")).toBe(false);
});

test("counted armourer roles read as slots with the creative category", () => {
  expect(parseGigPosting("post a gig: need 2 armourers in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "creative" });
  expect(parseGigPosting("post a gig: need two armourers in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "creative" });
  expect(parseGigPosting("need an armourer in Brooklyn, $50/hr")).toMatchObject({ category: "creative" });
  expect(parseGigPosting("post a gig: need armoury work in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a stylist in Brooklyn, $50/hr").category).toBe("creative");
});

test("refused or audience armourers do not supply the category", () => {
  expect(parseGigPosting("post a gig: no armourers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a tutor for armourers").category).toBe("tutoring");
});

test("an armourer offering services reads as a natural gig offering", () => {
  expect(parseNaturalGigIntent("I'm an armourer offering armour repair in Brooklyn")).toMatchObject({
    side: "offering",
    category: "creative",
  });
  expect(classify("I'm an armourer offering armour repair in Brooklyn").desireId).toBe("offer_local_service");
});
