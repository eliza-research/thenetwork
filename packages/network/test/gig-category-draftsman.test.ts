import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a draftsman gig reads as dev_design like a designer gig", () => {
  expect(parseGigPosting("post a gig: need a draftsman in Brooklyn, $50/hr").category).toBe("dev_design");
  expect(parseGigPosting("post a gig: need 2 draftsmen in Brooklyn, $50/hr")).toMatchObject({ category: "dev_design", slots: 2 });
  expect(parseGigPosting("post a gig: need two draftsmen in Brooklyn, $50/hr")).toMatchObject({ category: "dev_design", slots: 2 });
  expect(parseGigPosting("post a gig: need a draftsperson in Brooklyn, $50/hr").category).toBe("dev_design");
  expect(parseGigPosting("post a gig: need technical drafting in Brooklyn, $50/hr").category).toBe("dev_design");
  expect(parseGigPosting("post a gig: need a designer in Brooklyn, $50/hr").category).toBe("dev_design");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a draftsman")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three draftsmen").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no draftsmen needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a draftsmanx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a draft in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two draftsmen in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a draftsman?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a developer in Brooklyn, $50/hr").category).toBe("dev_design");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("draftswoman/draftswomen forms are dev_design (reviewer)", () => {
  expect(parseGigPosting("post a gig: need a draftswoman in Brooklyn, $50/hr").category).toBe("dev_design");
  expect(parseGigPosting("post a gig: need 2 draftswomen in Brooklyn, $50/hr")).toMatchObject({ category: "dev_design", slots: 2 });
});
