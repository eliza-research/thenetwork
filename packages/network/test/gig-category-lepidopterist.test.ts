import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a lepidopterist gig reads as labor_moving like an exterminator gig", () => {
  expect(parseGigPosting("post a gig: need a lepidopterist in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 lepidopterists in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two lepidopterists in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need an exterminator in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a lepidopterist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three lepidopterists").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no lepidopterists needed").category).toBeUndefined();
  expect(isGigCommand("need two lepidopterists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a lepidopterist?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a dipterist, $50/hr").category).toBeUndefined();
});
