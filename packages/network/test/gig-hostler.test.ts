import { expect, test } from "vitest";
import { classify } from "../src/classify.ts";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a hostler gig starts intake like a handyman gig", () => {
  expect(isGigCommand("need a hostler in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 hostlers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two hostlers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need a hostler in Brooklyn?")).toBe(false);
});

test("counted hostler roles read as slots with the labor_moving category", () => {
  expect(parseGigPosting("post a gig: need 2 hostlers in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "labor_moving" });
  expect(parseGigPosting("post a gig: need two hostlers in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "labor_moving" });
  expect(parseGigPosting("need a hostler in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving" });
  expect(parseGigPosting("post a gig: need hostlers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a handyman in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("refused or audience hostlers do not supply the category", () => {
  expect(parseGigPosting("post a gig: no hostlers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a tutor for hostlers").category).toBe("tutoring");
});

test("a hostler offering services reads as a natural gig offering", () => {
  expect(parseNaturalGigIntent("I'm a hostler offering stable care in Brooklyn")).toMatchObject({
    side: "offering",
    category: "labor_moving",
  });
  expect(classify("I'm a hostler offering stable care in Brooklyn").desireId).toBe("offer_local_service");
});
