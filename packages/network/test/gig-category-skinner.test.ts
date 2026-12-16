import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a skinner gig reads as labor_moving like a handyman or mover gig", () => {
  expect(parseGigPosting("post a gig: need a skinner in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 skinners in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two skinners in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(isGigCommand("need a skinner in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 skinners in Brooklyn, $50/hr")).toBe(true);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a skinnerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("Do you need a skinner?")).toBe(false);
});
