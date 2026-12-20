import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a tree trimmer gig reads as labor_moving like an arborist gig", () => {
  expect(parseGigPosting("post a gig: need a tree trimmer in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 tree trimmers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two tree trimmers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need an arborist in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a tree trimmer")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three tree trimmers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no tree trimmers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a tree trimmerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two tree trimmers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a tree trimmer?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a chauffeur in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("review spellings for tree trimmer classify as labor_moving", () => {
  expect(parseGigPosting("post a gig: need a tree-trimmer in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 tree-trimmers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
});
