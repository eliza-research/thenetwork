import { expect, test } from "vitest";
import { classify } from "../src/classify.ts";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a muralist gig starts intake like a stylist gig", () => {
  expect(isGigCommand("need a muralist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 muralists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two muralists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need a muralist in Brooklyn?")).toBe(false);
});

test("counted muralist roles read as slots with the creative category", () => {
  expect(parseGigPosting("post a gig: need 2 muralists in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "creative" });
  expect(parseGigPosting("post a gig: need two muralists in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "creative" });
  expect(parseGigPosting("need a muralist in Brooklyn, $50/hr")).toMatchObject({ category: "creative" });
  expect(parseGigPosting("post a gig: need a mural in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a stylist in Brooklyn, $50/hr").category).toBe("creative");
});

test("refused or audience muralists do not supply the category", () => {
  expect(parseGigPosting("post a gig: no muralists needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a tutor for muralists").category).toBe("tutoring");
});

test("a muralist offering services reads as a natural gig offering", () => {
  expect(parseNaturalGigIntent("I'm a muralist offering murals in Brooklyn")).toMatchObject({
    side: "offering",
    category: "creative",
  });
  expect(classify("I'm a muralist offering murals in Brooklyn").desireId).toBe("offer_local_service");
});
