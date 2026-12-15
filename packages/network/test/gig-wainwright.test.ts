import { expect, test } from "vitest";
import { classify } from "../src/classify.ts";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a wainwright gig starts intake like a handyman gig", () => {
  expect(isGigCommand("need a wainwright in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 wainwrights in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two wainwrights in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need a wainwright in Brooklyn?")).toBe(false);
});

test("counted wainwright roles read as slots with the labor_moving category", () => {
  expect(parseGigPosting("post a gig: need 2 wainwrights in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "labor_moving" });
  expect(parseGigPosting("post a gig: need two wainwrights in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "labor_moving" });
  expect(parseGigPosting("need a wainwright in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving" });
  expect(parseGigPosting("post a gig: need a handyman in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("refused or audience wainwrights do not supply the category", () => {
  expect(parseGigPosting("post a gig: no wainwrights needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a tutor for wainwrights").category).toBe("tutoring");
});

test("a wainwright offering services reads as a natural gig offering", () => {
  expect(parseNaturalGigIntent("I'm a wainwright offering wagon repairs in Brooklyn")).toMatchObject({
    side: "offering",
    category: "labor_moving",
  });
  expect(classify("I'm a wainwright offering wagon repairs in Brooklyn").desireId).toBe("offer_local_service");
});
