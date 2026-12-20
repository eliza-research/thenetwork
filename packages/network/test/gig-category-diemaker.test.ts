import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a diemaker gig reads as labor_moving like a welder gig", () => {
  expect(parseGigPosting("post a gig: need a diemaker in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 diemakers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two diemakers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need a welder in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a diemaker")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three diemakers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no diemakers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a diemakerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two diemakers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a diemaker?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a mechanic in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need an assistant in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("review spellings for diemaker classify as labor_moving", () => {
  expect(parseGigPosting("post a gig: need a die maker in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 die makers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need a die-maker in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 die-makers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
});
