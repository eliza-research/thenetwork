import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a stevedore gig reads as labor_moving like a mover or handyman gig", () => {
  expect(parseGigPosting("post a gig: need a stevedore in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 stevedores in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two stevedores in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("a stevedore request starts a gig command, a question does not", () => {
  expect(isGigCommand("need a stevedore in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 stevedores in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need a stevedore?")).toBe(false);
});

test("a refused stevedore and lookalikes do not supply the category", () => {
  expect(parseGigPosting("post a gig: need a tutor, not a stevedore").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a stevedoring in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a stevedorex in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 stevedoresx in Brooklyn, $50/hr").category).toBeUndefined();
});
