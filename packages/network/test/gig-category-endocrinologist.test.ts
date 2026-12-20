import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("an endocrinologist gig reads as labor_moving like an exterminator gig", () => {
  expect(parseGigPosting("post a gig: need an endocrinologist in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 endocrinologists in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two endocrinologists in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need an exterminator in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not an endocrinologist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three endocrinologists").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no endocrinologists needed").category).toBeUndefined();
  expect(isGigCommand("need two endocrinologists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need an endocrinologist?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
