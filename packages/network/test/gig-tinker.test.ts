import { expect, test } from "vitest";
import { classify } from "../src/classify.ts";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a tinker gig starts intake like a handyman gig", () => {
  expect(isGigCommand("need a tinker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a tinkerer in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 tinkers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two tinkers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need a tinker in Brooklyn?")).toBe(false);
});

test("counted tinker roles read as slots with the labor_moving category", () => {
  expect(parseGigPosting("post a gig: need 2 tinkers in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "labor_moving" });
  expect(parseGigPosting("post a gig: need two tinkers in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "labor_moving" });
  expect(parseGigPosting("need a tinker in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving" });
  expect(parseGigPosting("post a gig: need a tinkerer in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a handyman in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("refused or audience tinkers do not supply the category", () => {
  expect(parseGigPosting("post a gig: no tinkers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a tutor for tinkers").category).toBe("tutoring");
});

test("a tinker offering services reads as a natural gig offering", () => {
  expect(parseNaturalGigIntent("I'm a tinker offering pot repair in Brooklyn")).toMatchObject({
    side: "offering",
    category: "labor_moving",
  });
  expect(classify("I'm a tinker offering pot repair in Brooklyn").desireId).toBe("offer_local_service");
});
