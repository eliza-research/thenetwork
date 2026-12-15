import { expect, test } from "vitest";
import { classify } from "../src/classify.ts";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a currier gig starts intake like a tailor gig", () => {
  expect(isGigCommand("need a currier in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 curriers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two curriers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need a currier?")).toBe(false);
});

test("counted currier roles read as slots with the creative category", () => {
  expect(parseGigPosting("post a gig: need 2 curriers in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need two curriers in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("need a currier in Brooklyn, $50/hr")).toMatchObject({ category: "creative" });
  expect(parseGigPosting("need 2 curriers in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "creative" });
});

test("a currier offering services reads as a natural gig offering", () => {
  expect(parseNaturalGigIntent("I'm a currier offering leather dressing")).toMatchObject({
    side: "offering",
    category: "creative",
  });
  expect(classify("I'm a currier offering leather dressing").desireId).toBe("offer_local_service");
});
