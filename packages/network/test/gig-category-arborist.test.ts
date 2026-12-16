import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("an arborist gig reads as labor_moving like a handyman gig", () => {
  expect(isGigCommand("need an arborist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 arborists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need an arborist in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 arborists in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two arborists in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need a tree surgeon in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("an arborist offering reads like sibling trades, and a refused arborist does not set the category", () => {
  expect(parseNaturalGigIntent("I'm an arborist offering tree care in Brooklyn, $50/hr")).toMatchObject({ side: "offering", category: "labor_moving" });
  expect(parseGigPosting("post a gig: not an arborist, need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
  expect(isGigCommand("Do you need an arborist?")).toBe(false);
});
