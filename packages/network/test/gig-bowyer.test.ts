import { expect, test } from "vitest";
import { classify } from "../src/classify.ts";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a bowyer gig starts intake like a carpenter/tailor gig", () => {
  expect(isGigCommand("need a bowyer in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 bowyers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two bowyers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need a bowyer?")).toBe(false);
});

test("counted bowyer roles read as slots with the creative category", () => {
  expect(parseGigPosting("post a gig: need 2 bowyers in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need two bowyers in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("need a bowyer in Brooklyn, $50/hr")).toMatchObject({ category: "creative" });
  expect(parseGigPosting("need 2 bowyers in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "creative" });
});

test("a bowyer offering services reads as a natural gig offering", () => {
  expect(parseNaturalGigIntent("I'm a bowyer offering custom longbows")).toMatchObject({
    side: "offering",
    category: "creative",
  });
  expect(classify("I'm a bowyer offering custom longbows").desireId).toBe("offer_local_service");
});
