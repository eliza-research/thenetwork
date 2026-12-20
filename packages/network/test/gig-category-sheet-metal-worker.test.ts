import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a sheet metal worker gig reads as labor_moving like a carpenter or plumber gig", () => {
  expect(parseGigPosting("post a gig: need a sheet metal worker in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 sheet metal workers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two sheet metal workers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a plumber in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a sheet metal worker")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three sheet metal workers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no sheet metal workers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a sheet metal workerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need sheet metal in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two sheet metal workers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a sheet metal worker?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
