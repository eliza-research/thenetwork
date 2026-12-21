import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a pipefitter gig reads as labor_moving like a welder gig", () => {
  expect(parseGigPosting("post a gig: need a pipefitter in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 pipefitters in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two pipefitters in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need a welder in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a pipefitter")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three pipefitters").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no pipefitters needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a pipefitterx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need an outfitter in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two pipefitters in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a pipefitter?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("bare comparative fitter is not labor_moving (reviewer)", () => {
  expect(parseGigPosting("post a gig: need a trainer to get fitter in Brooklyn, $50/hr").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a steamfitter in Brooklyn, $50/hr").category).toBe("labor_moving");
});
