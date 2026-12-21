import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a boatbuilder gig reads as labor_moving like a carpenter gig", () => {
  expect(parseGigPosting("post a gig: need a boatbuilder in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 boatbuilders in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two boatbuilders in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a boatbuilder")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three boatbuilders").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no boatbuilders needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a boatbuilderx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two boatbuilders in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a boatbuilder?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a chauffeur in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("spaced boat builder form is labor_moving with slots (review)", () => {
  expect(parseGigPosting("post a gig: need 2 boat builders in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need a boat-builder in Brooklyn, $50/hr").category).toBe("labor_moving");
});
