import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("an oilman gig reads as labor_moving like a mover or handyman gig", () => {
  expect(parseGigPosting("post a gig: need an oilman in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 oilmen in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two oilmen in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("an oilman request starts a gig command, a question does not", () => {
  expect(isGigCommand("need an oilman in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 oilmen in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need an oilman?")).toBe(false);
});

test("a refused oilman and lookalikes do not supply the category", () => {
  expect(parseGigPosting("post a gig: need a tutor, not an oilman").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need oil in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need an oilmanx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 oilmenx in Brooklyn, $50/hr").category).toBeUndefined();
});
