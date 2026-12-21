import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a horsebreaker gig reads as labor_moving like a locksmith gig", () => {
  expect(parseGigPosting("post a gig: need a horsebreaker in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 horsebreakers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two horsebreakers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need a locksmith in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a horsebreaker")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three horsebreakers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no horsebreakers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a horsebreakerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two horsebreakers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a horsebreaker?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
