import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a haulier gig reads as labor_moving like a mover gig", () => {
  expect(parseGigPosting("post a gig: need a haulier in Brooklyn, $25/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 hauliers in Brooklyn, $25/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two hauliers in Brooklyn, $25/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need haulage in Brooklyn, $25/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $25/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a haulier")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three hauliers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no hauliers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a haulierx in Brooklyn, $25/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need haulagex in Brooklyn, $25/hr").category).toBeUndefined();
  expect(isGigCommand("need two hauliers in Brooklyn, $25/hr")).toBe(true);
  expect(isGigCommand("Need a haulier?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $25/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $25/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $25/hr").category).toBe("tutoring");
});
