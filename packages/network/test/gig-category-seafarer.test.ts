import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a seafarer gig reads as labor_moving like a mover gig", () => {
  expect(parseGigPosting("post a gig: need a seafarer in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 seafarers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two seafarers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need seafaring in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a seafarer")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three seafarers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no seafarers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a seafarerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need seafaringx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two seafarers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a seafarer?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
