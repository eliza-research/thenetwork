import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a workman gig reads as labor_moving like a mover or handyman gig", () => {
  expect(parseGigPosting("post a gig: need a workman in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 workmen in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two workmen in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("a workman request starts a gig command, a question does not", () => {
  expect(isGigCommand("need a workman in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 workmen in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need a workman?")).toBe(false);
});

test("a refused workman and lookalikes do not supply the category", () => {
  expect(parseGigPosting("post a gig: need a tutor, not a workman").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a work in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a workmanx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 workmenx in Brooklyn, $50/hr").category).toBeUndefined();
});
