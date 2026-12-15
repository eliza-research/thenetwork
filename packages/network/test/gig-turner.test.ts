import { expect, test } from "vitest";
import { classify } from "../src/classify.ts";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a turner gig starts intake like a carpenter/tailor gig", () => {
  expect(isGigCommand("need a turner in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a woodturner in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 turners in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two turners in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need a turner?")).toBe(false);
});

test("counted turner roles read as slots with the creative category", () => {
  expect(parseGigPosting("post a gig: need 2 turners in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need two turners in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("need a turner in Brooklyn, $50/hr")).toMatchObject({ category: "creative" });
  expect(parseGigPosting("need 2 woodturners in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "creative" });
});

test("a turner offering services reads as a natural gig offering", () => {
  expect(parseNaturalGigIntent("I'm a woodturner offering custom bowls")).toMatchObject({
    side: "offering",
    category: "creative",
  });
  expect(classify("I'm a turner offering custom bowls").desireId).toBe("offer_local_service");
});
