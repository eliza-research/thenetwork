import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a gleaner gig reads as labor_moving like a gardener gig", () => {
  expect(parseGigPosting("post a gig: need a gleaner in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 gleaners in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two gleaners in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need a gardener in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a gleaner")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three gleaners").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no gleaners needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a gleanerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two gleaners in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a gleaner?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a landscaper in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("gleaning activity form is labor_moving (review)", () => {
  expect(parseGigPosting("post a gig: need gleaning after the harvest, $50/hr").category).toBe("labor_moving");
});
