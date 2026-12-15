import { expect, test } from "vitest";
import { classify } from "../src/classify.ts";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a cutler gig starts intake like a tailor/stylist gig", () => {
  expect(isGigCommand("need a cutler in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 cutlers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two cutlers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need a cutler?")).toBe(false);
});

test("counted cutler roles read as slots with the creative category", () => {
  expect(parseGigPosting("post a gig: need 2 cutlers in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need two cutlers in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("need a cutler in Brooklyn, $50/hr")).toMatchObject({ category: "creative" });
  expect(parseGigPosting("need 2 cutlers in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "creative" });
});

test("a cutler offering services reads as a natural gig offering", () => {
  expect(parseNaturalGigIntent("I'm a cutler offering knife sharpening")).toMatchObject({
    side: "offering",
    category: "creative",
  });
  expect(classify("I'm a cutler offering knife sharpening").desireId).toBe("offer_local_service");
});
