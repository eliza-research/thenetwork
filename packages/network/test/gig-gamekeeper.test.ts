import { expect, test } from "vitest";
import { classify } from "../src/classify.ts";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a gamekeeper gig starts intake like a handyman gig", () => {
  expect(isGigCommand("need a gamekeeper in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 gamekeepers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two gamekeepers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need a gamekeeper in Brooklyn?")).toBe(false);
});

test("counted gamekeeper roles read as slots with the labor_moving category", () => {
  expect(parseGigPosting("post a gig: need 2 gamekeepers in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "labor_moving" });
  expect(parseGigPosting("post a gig: need two gamekeepers in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "labor_moving" });
  expect(parseGigPosting("need a gamekeeper in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving" });
  expect(parseGigPosting("post a gig: need gamekeeping help in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a handyman in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("refused or audience gamekeepers do not supply the category", () => {
  expect(parseGigPosting("post a gig: no gamekeepers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a tutor for gamekeepers").category).toBe("tutoring");
});

test("a gamekeeper offering services reads as a natural gig offering", () => {
  expect(parseNaturalGigIntent("I'm a gamekeeper offering estate wildlife management in Brooklyn")).toMatchObject({
    side: "offering",
    category: "labor_moving",
  });
  expect(classify("I'm a gamekeeper offering estate wildlife management in Brooklyn").desireId).toBe("offer_local_service");
});
