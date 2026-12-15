import { expect, test } from "vitest";
import { classify } from "../src/classify.ts";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a riveter gig starts intake like a handyman gig", () => {
  expect(isGigCommand("need a riveter in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 riveters in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two riveters in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need a riveter in Brooklyn?")).toBe(false);
});

test("counted riveter roles read as slots with the labor_moving category", () => {
  expect(parseGigPosting("post a gig: need 2 riveters in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "labor_moving" });
  expect(parseGigPosting("post a gig: need two riveters in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "labor_moving" });
  expect(parseGigPosting("need a riveter in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving" });
  expect(parseGigPosting("post a gig: need a handyman in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("refused or audience riveters do not supply the category", () => {
  expect(parseGigPosting("post a gig: no riveters needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a tutor for riveters").category).toBe("tutoring");
});

test("a riveter offering services reads as a natural gig offering", () => {
  expect(parseNaturalGigIntent("I'm a riveter offering riveting services in Brooklyn")).toMatchObject({
    side: "offering",
    category: "labor_moving",
  });
  expect(classify("I'm a riveter offering riveting services in Brooklyn").desireId).toBe("offer_local_service");
});
