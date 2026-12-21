import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a coachbuilder gig reads as labor_moving like a carpenter gig", () => {
  expect(parseGigPosting("post a gig: need a coachbuilder in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 coachbuilders in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two coachbuilders in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need a coach builder in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 coach-builders in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a coachbuilder")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three coachbuilders").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no coachbuilders needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a coachbuilderx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two coachbuilders in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a coachbuilder?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a coach in Brooklyn, $50/hr").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("coachbuilding activity form is labor_moving, coach stays tutoring (review)", () => {
  expect(parseGigPosting("post a gig: need coachbuilding for a vintage car, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a coach in Brooklyn, $50/hr").category).toBe("tutoring");
});
