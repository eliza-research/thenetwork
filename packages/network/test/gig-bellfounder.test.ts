import { expect, test } from "vitest";
import { classify } from "../src/classify.ts";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a bellfounder gig starts intake like a painter gig", () => {
  expect(isGigCommand("need a bellfounder in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 bellfounders in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two bellfounders in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need a bellfounder in Brooklyn?")).toBe(false);
});

test("counted bellfounder roles read as slots with the labor_moving category", () => {
  expect(parseGigPosting("post a gig: need 2 bellfounders in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "labor_moving" });
  expect(parseGigPosting("post a gig: need two bellfounders in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "labor_moving" });
  expect(parseGigPosting("need a bellfounder in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving" });
  expect(parseGigPosting("post a gig: need a painter in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("refused or audience bellfounders do not supply the category", () => {
  expect(parseGigPosting("post a gig: no bellfounders needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a server for bellfounders").category).toBe("event_staff");
});

test("a bellfounder offering services reads as a natural gig offering", () => {
  expect(parseNaturalGigIntent("I'm a bellfounder offering bell casting in Brooklyn")).toMatchObject({
    side: "offering",
    category: "labor_moving",
  });
  expect(classify("I'm a bellfounder offering bell casting in Brooklyn").desireId).toBe("offer_local_service");
});
