import { expect, test } from "vitest";
import { classify } from "../src/classify.ts";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a spectaclemaker gig starts intake like a painter gig", () => {
  expect(isGigCommand("need a spectaclemaker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 spectaclemakers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two spectaclemakers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need a spectaclemaker in Brooklyn?")).toBe(false);
});

test("counted spectaclemaker roles read as slots with the labor_moving category", () => {
  expect(parseGigPosting("post a gig: need 2 spectaclemakers in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "labor_moving" });
  expect(parseGigPosting("post a gig: need two spectaclemakers in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "labor_moving" });
  expect(parseGigPosting("need a spectaclemaker in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving" });
  expect(parseGigPosting("post a gig: need a painter in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("refused or audience spectaclemakers do not supply the category", () => {
  expect(parseGigPosting("post a gig: no spectaclemakers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a server for spectaclemakers").category).toBe("event_staff");
});

test("a spectaclemaker offering services reads as a natural gig offering", () => {
  expect(parseNaturalGigIntent("I'm a spectaclemaker offering eyeglass making in Brooklyn")).toMatchObject({
    side: "offering",
    category: "labor_moving",
  });
  expect(classify("I'm a spectaclemaker offering eyeglass making in Brooklyn").desireId).toBe("offer_local_service");
});
