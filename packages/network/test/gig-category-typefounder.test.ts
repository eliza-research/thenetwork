import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a typefounder gig reads as creative like a tailor gig", () => {
  expect(parseGigPosting("post a gig: need a typefounder in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a type-founder in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 typefounders in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two typefounders in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need typefounding in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need type-founding in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tailor in Brooklyn, $50/hr").category).toBe("creative");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a typefounder")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three typefounders").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no typefounders needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a typefounderx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need typefoundingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a founder in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two typefounders in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a typefounder?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
