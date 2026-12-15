import { expect, test } from "vitest";
import { classify } from "../src/classify.ts";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a collier gig starts intake like a painter gig", () => {
  expect(isGigCommand("need a collier in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 colliers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two colliers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need a collier in Brooklyn?")).toBe(false);
});

test("counted collier roles read as slots with the labor_moving category", () => {
  expect(parseGigPosting("post a gig: need 2 colliers in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "labor_moving" });
  expect(parseGigPosting("post a gig: need two colliers in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "labor_moving" });
  expect(parseGigPosting("need a collier in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving" });
  expect(parseGigPosting("post a gig: need a painter in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("refused or audience colliers do not supply the category", () => {
  expect(parseGigPosting("post a gig: no colliers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a server for colliers").category).toBe("event_staff");
});

test("a collier offering services reads as a natural gig offering", () => {
  expect(parseNaturalGigIntent("I'm a collier offering coal mining in Brooklyn")).toMatchObject({
    side: "offering",
    category: "labor_moving",
  });
  expect(classify("I'm a collier offering coal mining in Brooklyn").desireId).toBe("offer_local_service");
});
